const { recurringDispatchDuePatch } = require('./scheduling/recurring-dispatch-due');
const { NOT_A_ROUTE_STOP_STATUSES } = require('./stops-ahead');
const crypto = require('crypto');
const db = require('../models/db');
const logger = require('./logger');
const { assertAssignableTechnician, NOT_ASSIGNABLE } = require('./technician-eligibility');
const { techWorkDaysLive, techShiftHoursLive } = require('../config/feature-gates');

// A caller-chosen slot technician who became ineligible between availability
// and this commit is a "pick another slot" outcome for the customer, not an
// internal 422 naming staff: translate it to the route's SLOT_TAKEN recovery
// (reschedule-public refreshes availability on that code).
//
// Work days (GATE_TECH_WORK_DAYS): every non-admin move is automatic (customer,
// rain-out, auto-dispatch, AI), so a kept technician who does not work that
// weekday is refused the same way. An admin move only warns
// (officeSlotTechnician below): the office decides.
//
// Shift hours (GATE_TECH_SHIFT_HOURS, D4): `block` is the visit as the move will
// leave it: its window and its stored length. The caller passes it only for a
// move whose shift is read (reschedule: `shiftRead`). An automatic move is judged
// on it: a kept technician whose shift that day does not hold the block is
// refused the same way. The block is judged through shiftBlockMinutes
// (window-rules.js): PostgreSQL reads "4:05 PM" as 16:05 and keeps the seconds
// of "12:00:30", so a time the check cannot read exactly is a block no shift holds.
const slotNoLongerAvailable = () => Object.assign(new Error('That time slot is no longer available. Please pick another.'), {
  statusCode: 409,
  status: 409,
  isOperational: true,
  code: 'SLOT_TAKEN',
});
// Is this a move that obeys the shift hours (GATE_TECH_SHIFT_HOURS)? An automatic
// one: the office's own move does not, the office decides.
const automaticShiftLive = (initiatedBy) => initiatedBy !== 'admin' && techShiftHoursLive();
// The office's own move (D4 part 3c): told, never refused for a work day or a shift.
// The day's other rules are asked as before (not of a move that keeps the day and
// the technician: `shiftOnly`). Then one line is added to `warnings` (a Set the caller
// reads): the day-off line, or, on a day the technician works, the shift line when the
// shift does not hold `landed`, the row as the move leaves it
// (technician-eligibility.dayWarningFor). A move that changes only the hours is told
// the shift line alone. A grouped stop's member (`unitMember`) states nothing with the
// shift gate on: the unit's move may hand it to another technician after this call, so
// the unit tells the office once every write is done, from the rows the move leaves
// (visit-groups unitOfficeLines). Gate off: the member's day-off line, as before.
async function officeSlotTechnician(technicianId, trx, date, { warnings, shiftOnly, landed, unitMember }) {
  if (!shiftOnly) await assertAssignableTechnician(technicianId, { conn: trx, date, workDays: false });
  if (!warnings || (unitMember && techShiftHoursLive())) return;
  const line = await require('./technician-eligibility').dayWarningFor(technicianId, String(date).slice(0, 10), {
    conn: trx, block: landed, shiftOnly,
  });
  if (line) warnings.add(line);
}
async function assertAssignableSlotTechnician(technicianId, trx, date, { initiatedBy = null, warnings = null, block = null, shiftOnly = false, landed = null, unitMember } = {}) {
  try {
    if (initiatedBy === 'admin') return await officeSlotTechnician(technicianId, trx, date, { warnings, shiftOnly, landed, unitMember });
    const hours = block ? require('./scheduling/window-rules').shiftBlockMinutes(block) : undefined;
    // shiftOnly: a move that changes only the hours. It keeps the day and the
    // technician dispatch gave the visit, so it is judged on the shift alone
    // (shiftExcluding), not on the day's other rules, and refused the same way.
    if (shiftOnly) {
      if (await require('./technician-eligibility').shiftExcluding(trx, technicianId, date, hours)) {
        throw Object.assign(new Error('outside the shift'), { code: NOT_ASSIGNABLE });
      }
      return;
    }
    await assertAssignableTechnician(technicianId, { conn: trx, date, workDays: true, hours });
  } catch (err) {
    if (err.code !== NOT_ASSIGNABLE) throw err;
    throw slotNoLongerAvailable();
  }
}
const { scheduledServiceTrackTokenExpiry } = require('./track-token-expiry');
// Lazy: time-promise pulls the promise readers, which must not load while this module loads.
const moveIntentColumns = (...args) => require('./time-promise').moveIntentColumns(...args);
// Is `row` a Waves Assessment, for a customer-surface move's intent (time-promise moveIntentFor)? Read only for a customer
// surface; false otherwise. A failed read is false: the move then records no intent, as for every other visit (the night
// run's own assessment hold, eligibility.js isPersonPlacedVisit, reads the identity itself and fails closed).
async function customerMoveAssessment(conn, options, row) {
  if (!require('./time-promise').isCustomerMoveSurface(options)) return false;
  try {
    return await require('./assessment-booking').isAssessmentBooking(row, conn);
  } catch (_) {
    return false;
  }
}
const { clearTechCurrentJob } = require('./tech-status');
const { shiftCallFollowUpsForParentMove, planCallFollowUpShift } = require('./call-booking-catalog');
const { findConflictingVisits, acquireOccupancyLock, acquireOccupancyLocks, techScopedConfirmActive } = require('./scheduling/occupancy');
const { lockTechDays } = require('./scheduling/tech-day-lock');

// Single-move occupancy lock: acquires the destination date lock on every timed
// move (unless REBOOKER_NULL_END_OCCUPANCY=off skips a null-end gate) and on
// every untimed date change; when options.lockSourceDate is set (every
// auto-dispatch move), acquires both source and destination locks in sorted order.
async function acquireMoveOccupancyLocks(trx, options, originalDate, newDateStr, windowStart, occupancyGateEnd) {
  if (!newDateStr) return;
  const srcDate = dateOnly(originalDate);
  if (options && options.lockSourceDate === true) {
    return acquireOccupancyLocks(trx, [srcDate, newDateStr]);
  }
  if (windowStart) {
    if (!occupancyGateEnd) return;
    return acquireOccupancyLock(trx, newDateStr);
  }
  if (srcDate !== newDateStr) return acquireOccupancyLock(trx, newDateStr);
}
const { resolveStopCoords } = require('./scheduling/travel-gap');
const pickerRoute = require('./scheduling/picker-route-offers');
const { arrivalWindowRoutingEnabled, prepareArrivalCapacity, verifyArrivalCapacity, persistArrivalOrder, placeMovedVisit } = require('./scheduling/arrival-route');
const { clearLoneSourceDayRouteOrder } = require('./scheduling/lone-route-order');
const { recordAutoRescheduleEscalation } = require('./scheduling/reschedule-escalation');
const { guardedCoordSelects, preloadServiceLocations } = require('./scheduling/day-stops');
const { getIo } = require('../sockets');
const visitLiveActivity = require('./visit-live-activity');
const {
  parseETDateTime, etParts, etDateString, addETDays,
  addETMonthsByWeekday, etNthWeekdayOfMonth, sameDayWindowElapsed,
  deriveWindowEnd, windowDurationMinutes, dateOnlyString,
} = require('../utils/datetime-et');

// The window ONE series occurrence lands on, from ITS OWN stored window /
// duration: a start-only move derives each occurrence's end from its own
// span (stored span → estimated_duration_minutes → 60) — never the anchor's
// — so a 60-min and a 120-min sibling each keep their span; a full window
// applies as given; no window keeps the row's own. With
// options.adminWindowRules (the dispatch route) every landing window is
// run through the shared admin validator (scheduling/window-rules.js) and a
// single failing occurrence — e.g. a legacy 07:00 sibling — aborts the
// whole series (422, inside the trx, nothing moved).
function seriesOccurrenceWindow(win, sib, options = {}) {
  const sibDuration = windowDurationMinutes(sib.window_start, sib.window_end, sib.estimated_duration_minutes);
  const start = win.start || sib.window_start || null;
  let end = win.end || null;
  // A null end that survives the toggle below must be PERSISTED null: the
  // validator derives a temporary end from the duration to judge the block,
  // and that derived value must never leak back onto the row when the
  // rollback switch says "keep the legacy null" (a revert toggle outranks a
  // derivation).
  let endStaysNull = false;
  if (!end) {
    // REBOOKER_NULL_END_OCCUPANCY=off is the rollback toggle for null-end
    // derivation — it outranks this derivation too (legacy: keep the row's
    // own end, null included).
    const deriveNullEnd = process.env.REBOOKER_NULL_END_OCCUPANCY !== 'off';
    end = (win.start && deriveNullEnd) ? deriveWindowEnd(win.start, sibDuration) : (sib.window_end || null);
    endStaysNull = !end;
  }
  if (options.adminWindowRules === true && (start || end)) {
    const { assertAdminAppointmentWindow } = require('./scheduling/window-rules');
    // windowEnd null → the validator derives a TEMPORARY end from the
    // occurrence's own duration purely to run end > start / end <= day end.
    const normalized = assertAdminAppointmentWindow({ windowStart: start, windowEnd: end, durationMinutes: sibDuration });
    // Persist the normalized pair only when this move sets a window; a
    // no-window move keeps the row's own (validated) values untouched.
    if (win.start) return { start: normalized.window_start, end: endStaysNull ? null : normalized.window_end };
  }
  return { start, end };
}

// A proposal's disclosed recurring dates/windows must match the locked
// move, including a cadence edit that leaves the same occurrence IDs.
function reviewedOccurrence(row, date, window = {}, options = {}, clearWindow = false) {
  const target = clearWindow ? { start: null, end: null } : seriesOccurrenceWindow(window, row, options);
  return { id: String(row.id), from_date: dateOnly(row.scheduled_date), status: row.status,
    customer_confirmed: row.customer_confirmed ?? null,
    from_start: row.window_start || null, from_end: row.window_end || null,
    duration: row.estimated_duration_minutes || null, property_id: row.property_id || null,
    date_exception: row.date_exception === true, cadence_date: dateOnly(row.date_exception_cadence_date) || null,
    to_date: date, to_start: target.start || null, to_end: target.end || null };
}

const REVIEWED_OCCURRENCE_FIELDS = [
  'id', 'from_date', 'status', 'customer_confirmed', 'from_start', 'from_end', 'duration', 'property_id',
  'date_exception', 'cadence_date', 'to_date', 'to_start', 'to_end',
];

function reviewedOccurrencesMatch(actual, expected) {
  if (actual.length !== expected.length) return false;
  return actual.every((row, index) => {
    const disclosed = expected[index];
    return disclosed && Object.keys(disclosed).length === REVIEWED_OCCURRENCE_FIELDS.length
      && REVIEWED_OCCURRENCE_FIELDS.every((field) => Object.prototype.hasOwnProperty.call(disclosed, field)
        && disclosed[field] === row[field]);
  });
}

const CONFLICT_SNAPSHOT_FIELDS = [
  'target_id', 'target_date', 'target_start', 'target_end',
  'conflict_id', 'conflict_date', 'conflict_start', 'conflict_end',
  'conflict_duration', 'reason', 'warning', 'status', 'service_type',
];

function hhmm(value) {
  return value ? String(value).slice(0, 5) : null;
}

// Does this write change the row's hours? One definition, in window-rules: the Quick Move sheet asks
// the same question of each route stop before the tap (rain-out.js shiftLanding).
const hoursChangedBy = (update, row) => require('./scheduling/window-rules').hoursChangedBy(update, row);

// GATE_TECH_SHIFT_HOURS (D4 part 3b-2c): the shift check for one row of a stop a series move judges,
// the plan's visit there or a grouped partner. `row` is the row as read and `update` its write:
// together they are the row as the move leaves it, on the technician it then carries. Not asked when
// `live` is false, and not of a row the write leaves on its day, its hours and its technician.
//   - The tapped stop (`tapped`): the move places it, so that technician's shift on `dateStr` must
//     hold its block (its hours and its stored length).
//   - A later stop keeps its hours and changes its day only. It is refused only when the move takes
//     it from inside the shift to outside it: a block the shift did not hold on the day it leaves is
//     the office's placement, and stays the office's (shiftLostByDayChange, the rule a call-booked
//     follow-up that moves with its visit is judged by too).
// Judged on the shift alone (shiftOnly): the day's other rules are asked where they were. A landing
// with no window has no hours to judge, and a time that is no clock time is refused wherever the
// technician has a shift (shiftBlockMinutes).
// The office's own move (D4 part 3c) is never refused here, and `live` is true for its tapped stop
// only (stopShiftLive). Its move of a day or a technician is told where the day's rules are asked.
// This tells the one case that is left: the stop keeps its day and its technician and takes new
// hours (`warnings`, the shift line alone).
async function assertSeriesRowInsideShift(trx, { live, tapped, row, update, dateStr, dayChanges, initiatedBy, warnings }) {
  if (!live) return;
  const landed = { ...row, ...update };
  const technicianId = landed.technician_id || null;
  const dayOrTechMove = dayChanges || technicianId !== (row.technician_id || null);
  if (!dayOrTechMove && !hoursChangedBy(update, row)) return;
  if (initiatedBy === 'admin') {
    if (!dayOrTechMove) await assertAssignableSlotTechnician(technicianId, trx, dateStr, { initiatedBy, warnings, shiftOnly: true, landed });
    return;
  }
  if (tapped) return assertAssignableSlotTechnician(technicianId, trx, dateStr, { initiatedBy, shiftOnly: true, block: landed });
  if (await require('./technician-eligibility').shiftLostByDayChange(trx, technicianId, landed, dateOnlyString(row.scheduled_date), dateStr)) throw slotNoLongerAvailable();
}

// Did this single move change the slot (the date or the window start)? Only then does it record an intent (moveIntentColumns).
function slotChangedBy(service, updates, newDateStr) {
  return dateOnlyString(service.scheduled_date) !== newDateStr || hhmm(updates.window_start) !== hhmm(service.window_start);
}

function conflictSnapshotItem(target, row) {
  // Give the target-shaped arrival/capacity verdict a stable synthetic id.
  const synthetic = row?.conflict_reason && String(row.id) === String(target.id);
  const reason = row?.conflict_reason || 'overlap';
  return {
    target_id: String(target.id),
    target_date: dateOnly(target.date),
    target_start: hhmm(target.windowStart),
    target_end: hhmm(target.windowEnd),
    conflict_id: synthetic ? `infeasible:${reason}` : String(row.id),
    conflict_date: synthetic ? dateOnly(target.date) : dateOnly(row.scheduled_date),
    conflict_start: hhmm(row.window_start),
    conflict_end: hhmm(row.window_end),
    conflict_duration: row.estimated_duration_minutes == null ? null : Number(row.estimated_duration_minutes),
    reason,
    // base_warning: the unchanged sentence beside the worded warning, which carries
    // clock times that can differ between a review and its apply.
    warning: row.base_warning || row.warning || null,
    // Target status may change when reviewed moves land pending.
    status: synthetic ? null : (row.status || null),
    service_type: row.service_type || null,
  };
}

function sortConflictSnapshot(rows) {
  return [...rows].sort((a, b) => {
    for (const field of CONFLICT_SNAPSHOT_FIELDS) {
      const cmp = String(a[field] ?? '').localeCompare(String(b[field] ?? ''));
      if (cmp) return cmp;
    }
    return 0;
  });
}

function conflictSnapshotsMatch(actual, expected) {
  if (!Array.isArray(expected) || actual.length !== expected.length) return false;
  const want = sortConflictSnapshot(expected);
  return sortConflictSnapshot(actual).every((row, index) => {
    const disclosed = want[index];
    return disclosed && CONFLICT_SNAPSHOT_FIELDS.every((field) =>
      Object.prototype.hasOwnProperty.call(disclosed, field) && disclosed[field] === row[field]);
  });
}

function conflictsChanged() {
  return Object.assign(new Error('The destination schedule changed. Refresh the proposal.'), {
    statusCode: 409,
    status: 409,
    isOperational: true,
    code: 'CONFLICTS_CHANGED',
  });
}

function isSharedArrivalMoveAllowed({ initiatedBy, options, service, keptTechId, overlapAdvisory }) {
  const { sharedArrivalWindowsLive } = require('./scheduling/shared-arrival-windows');
  if (!sharedArrivalWindowsLive() || overlapAdvisory || !keptTechId || service?.visit_id != null) return false;
  return isNightWriter(initiatedBy) || options?.allowSharedArrivalWindow === true;
}

function isCoVisitSameHourMoveAllowed({ initiatedBy, options, service, keptTechId, overlapAdvisory }) {
  if (overlapAdvisory || !keptTechId || service?.visit_id != null || !service?.customer_id) return false;
  if (options?.allowCoVisitSameHour === true) return true;
  if (!isNightWriter(initiatedBy)) return false;
  const { isCoVisitPairingEnabled } = require('./auto-dispatch/config');
  return isCoVisitPairingEnabled();
}

function shouldRunKeptTechOverlap({ keptTechId, updates, occupancyGateEnd, useArrivalWindows, sharedHourAllowed, coVisitSameHourAllowed = false }) {
  return Boolean(keptTechId && updates.window_start && occupancyGateEnd && !useArrivalWindows && !sharedHourAllowed && !coVisitSameHourAllowed);
}

function isScopedProbeInEffect({ keptTechId, updates, occupancyGateEnd, options, sharedHourAllowed, coVisitSameHourAllowed = false }) {
  if (!keptTechId || !updates.window_start || !occupancyGateEnd) return false;
  return sharedHourAllowed || coVisitSameHourAllowed || (options.occupancyTechBlind !== true && techScopedConfirmActive());
}

const SHARED_LATE_HOUR_START_MIN = 17 * 60;

async function loadSharedCandidateStop(trx, { service, serviceId, keptTechId, updates, occupancyGateEnd }) {
  const { hasUsableCoords, loadServiceCoordsForSharedCheck } = require('./scheduling/shared-arrival-windows');
  const hasCoords = hasUsableCoords(service);
  const needsPremise = service.customer_address_line1 === undefined;
  const loaded = (!hasCoords || needsPremise) ? await loadServiceCoordsForSharedCheck(trx, serviceId) : null;
  const coords = hasCoords
    ? { lat: Number(service.lat), lng: Number(service.lng) }
    : (loaded ? { lat: loaded.lat, lng: loaded.lng } : null);
  const premiseFields = {};
  if (loaded && loaded.customer_address_line1 !== undefined) {
    if (service.service_address_line1 === undefined) {
      Object.assign(premiseFields, {
        service_address_line1: loaded.service_address_line1,
        service_address_line2: loaded.service_address_line2,
        service_address_city: loaded.service_address_city,
        service_address_zip: loaded.service_address_zip,
      });
    }
    Object.assign(premiseFields, {
      customer_address_line1: loaded.customer_address_line1,
      customer_address_line2: loaded.customer_address_line2,
      customer_city: loaded.customer_city,
      customer_state: loaded.customer_state,
      customer_zip: loaded.customer_zip,
    });
  }
  return {
    coords,
    candidateStop: {
      ...service,
      ...premiseFields,
      visit_id: service.visit_id ?? null,
      service_address_line1: premiseFields.service_address_line1 ?? service.service_address_line1 ?? null,
      id: serviceId,
      technician_id: keptTechId,
      window_start: updates.window_start,
      window_end: occupancyGateEnd,
      lat: coords ? coords.lat : null,
      lng: coords ? coords.lng : null,
      route_order: null,
    },
  };
}

async function tryClearCoVisitRebookerClash(trx, {
  dateStr, techId, candidateStop, serviceId, excludeServiceIds, occupancyClash,
}) {
  const { verifyTechDayCoVisitSameHour } = require('./scheduling/shared-arrival-windows');
  const verdict = await verifyTechDayCoVisitSameHour(trx, {
    dateStr,
    techId,
    candidateStop,
    candidateId: serviceId,
    replaceServiceId: serviceId,
    excludeServiceIds,
    clashIds: occupancyClash.map((c) => String(c.id)),
    enforceShiftReturn: true,
  });
  return verdict.fits === true ? { blocked: false, cleared: true, routeOrder: verdict.order || null } : null;
}

function autoPackSharedOpts(initiatedBy, windowStart, parseHHMM, maxConsecutive) {
  if (!isNightWriter(initiatedBy)) return {};
  const startMin = parseHHMM(windowStart);
  return { maxConsecutiveSharedHours: maxConsecutive, targetHour: startMin == null ? null : Math.floor(startMin / 60) };
}

function canDeferWholeDaySharedCheck(opts) {
  return opts.deferSharedArrivalCheckToCaller === true && Boolean(opts.trx) && isNightWriter(opts.initiatedBy);
}

function isCallerTrxDeferral(options) {
  return options?.deferSharedArrivalCheckToCaller === true && Boolean(options?.trx);
}

async function resolveNonOverlappingReturnClash(opts, endMin, deferWholeDay) {
  const { trx, service, serviceId, keptTechId, newDateStr, updates, occupancyGateEnd, excludeServiceIds, sharedHourAllowed } = opts;
  const needsLateReturnCheck = sharedHourAllowed && ((endMin != null && endMin > SHARED_LATE_HOUR_START_MIN) || techShiftHoursLive());
  if (!needsLateReturnCheck || deferWholeDay) return { blocked: false, cleared: false, routeOrder: null };
  const { verifyNonOverlappingReturnCutoff } = require('./scheduling/shared-arrival-windows');
  const { candidateStop } = await loadSharedCandidateStop(trx, {
    service, serviceId, keptTechId, updates, occupancyGateEnd,
  });
  const verdict = await verifyNonOverlappingReturnCutoff(trx, {
    dateStr: newDateStr, techId: keptTechId, candidateStop, serviceId, excludeServiceIds,
  });
  return { blocked: verdict.fits !== true, cleared: false, routeOrder: null };
}

async function resolveSharedArrivalRebookerClash(opts) {
  const {
    trx, service, serviceId, keptTechId, newDateStr, updates, occupancyGateEnd, excludeServiceIds, occupancyClash, sharedHourAllowed,
  } = opts;
  const coVisitSameHourAllowed = opts.coVisitSameHourAllowed === true;
  const NOOP = { blocked: false, cleared: false, routeOrder: null };
  if (!sharedHourAllowed && !coVisitSameHourAllowed) return NOOP;
  const hasClash = Array.isArray(occupancyClash) && occupancyClash.length > 0;
  const { parseHHMM } = require('./scheduling/window-rules');
  const deferWholeDay = canDeferWholeDaySharedCheck(opts);
  if (!hasClash) return resolveNonOverlappingReturnClash(opts, parseHHMM(occupancyGateEnd), deferWholeDay);
  const {
    MAX_CONSECUTIVE_SHARED_HOURS, isHardConflictRow, allSameCustomer, canShareHour, verifyTechDaySharedHours,
  } = require('./scheduling/shared-arrival-windows');
  if (occupancyClash.some((c) => isHardConflictRow(c, keptTechId))) return NOOP;
  const { coords, candidateStop } = await loadSharedCandidateStop(trx, {
    service, serviceId, keptTechId, updates, occupancyGateEnd,
  });
  if (!coords) return NOOP;
  if (coVisitSameHourAllowed) {
    const clearedCoVisit = await tryClearCoVisitRebookerClash(trx, {
      dateStr: newDateStr, techId: keptTechId, candidateStop, serviceId, excludeServiceIds, occupancyClash,
    });
    if (clearedCoVisit) return clearedCoVisit;
  }
  // One customer per hour (owner 2026-12-24): another customer's stop in the hour is a taken slot.
  if (!sharedHourAllowed || !allSameCustomer(occupancyClash, service.customer_id) || !canShareHour(candidateStop)) return NOOP;
  // Atomic full-day repack shifts neighbors before calling reschedule() inside one trx
  // and immediately enforces assertNoClash() under the new planned route_order. Deferring
  // the redundant whole-day simulation avoids reading stale pre-repack route_order values.
  if (deferWholeDay) return { blocked: false, cleared: true, routeOrder: null };
  const verdict = await verifyTechDaySharedHours(trx, {
    dateStr: newDateStr,
    techId: keptTechId,
    candidateStop,
    candidateId: serviceId,
    replaceServiceId: serviceId,
    excludeServiceIds,
    enforceShiftReturn: true,
    allowEqualHourPermutations: true,
    ...autoPackSharedOpts(opts.initiatedBy, updates?.window_start, parseHHMM, MAX_CONSECUTIVE_SHARED_HOURS),
  });
  return {
    blocked: false,
    cleared: verdict.fits === true,
    routeOrder: verdict.fits ? verdict.order : null,
  };
}

function shouldRejectOccupancy(occupancyClash, sharedCheck) {
  return (occupancyClash.length > 0 && !sharedCheck.cleared) || sharedCheck.blocked === true;
}

async function persistRescheduleRouteOrder(trx, {
  capacityCommitFit, sharedRouteOrder, newDateStr, serviceId, placementWindowChanged, useArrivalWindows, options, overlapAdvisory,
}) {
  if (capacityCommitFit) {
    await persistArrivalOrder(trx, capacityCommitFit, serviceId);
  } else if (Array.isArray(sharedRouteOrder) && sharedRouteOrder.length) {
    // When a shared-hour or same-hour co-visit overlap was cleared, persist its
    // certified route_order inside the 14-day horizon (keeping days 15+ unnumbered).
    await persistSharedArrivalRouteOrder(trx, sharedRouteOrder, newDateStr);
  } else if (placementWindowChanged && (useArrivalWindows || options.placeInRoute === true)) {
    // Staff route insertion: the staff check placed this visit between stops, so number
    // the day in that order and the board shows it where the box did.
    await placeMovedVisit(trx, {
      serviceId, staffSave: overlapAdvisory,
      ...(overlapAdvisory === true ? { lateDays: true } : {}),
      ...options.placeInRouteOpts,
    });
  }
}

async function persistSharedArrivalRouteOrder(trx, routeOrder, scheduledDate = null, now = new Date()) {
  if (!Array.isArray(routeOrder) || !routeOrder.length) return;
  const { isBeyondRouteOrderHorizon } = require('./scheduling/route-order-horizon');
  if (scheduledDate && isBeyondRouteOrderHorizon(scheduledDate, now)) {
    await trx('scheduled_services')
      .whereIn('id', routeOrder)
      .whereNotNull('route_order')
      .update({ route_order: null });
    return;
  }
  for (let idx = 0; idx < routeOrder.length; idx += 1) {
    await trx('scheduled_services')
      .where({ id: routeOrder[idx] })
      .whereRaw('route_order IS DISTINCT FROM ?', [idx + 1])
      .update({ route_order: idx + 1 });
  }
}

function seriesWindowChanged(sib, updateData, sibDateChanges, anchorTechChanges) {
  return Boolean(sibDateChanges || anchorTechChanges
    || String(updateData.window_start).slice(0, 5) !== String(sib.window_start || '').slice(0, 5));
}

async function rescheduleStopPin(trx, serviceId, service) {
  const stopCoords = await resolveStopCoords(trx, serviceId);
  if (stopCoords?.lat != null && stopCoords?.lng != null) {
    return { lat: Number(stopCoords.lat), lng: Number(stopCoords.lng) };
  }
  if (service?.lat != null && service?.lng != null) {
    return { lat: Number(service.lat), lng: Number(service.lng) };
  }
  if (service?.customer_id) {
    const cust = await trx('customers').where({ id: service.customer_id }).first('latitude', 'longitude');
    if (cust?.latitude != null && cust?.longitude != null) {
      return { lat: Number(cust.latitude), lng: Number(cust.longitude) };
    }
  }
  return null;
}

// The first visit of the technician's own route that overlaps [start, end) on `date`, for the single and the series move.
function techRouteOverlap(trx, { date, techId, start, end, excludeIds }) {
  return require('./visit-hold').excludeHeld(trx('scheduled_services')
    .where('scheduled_date', date)
    .where('technician_id', techId), 'scheduled_services')
    .whereNotIn('id', excludeIds)
    .whereNotIn('status', [...NOT_A_ROUTE_STOP_STATUSES, 'completed'])
    // Expired estimate-slot holds are dead weight until cleanup reclaims
    // them — same active-reservation predicate slot-reservation.js uses, so
    // a lapsed hold can't block a legitimate reschedule.
    .where((q) => {
      q.whereNull('reservation_expires_at')
        .orWhereRaw('reservation_expires_at > NOW()');
    })
    // COALESCE the nullable window_end (same predicate as slot-reservation) —
    // rows without an end time would otherwise never register as conflicts.
    .whereRaw(
      "window_start < ?::time AND COALESCE(window_end, window_start + ((COALESCE(NULLIF(estimated_duration_minutes, 0), 60)::text || ' minutes')::interval)) > ?::time",
      [end, start],
    )
    .first('id');
}

// GATE_PICKER_ROUTE_OFFERS (scheduling/picker-route-offers.js): the customer pages pass `routeOffers`. The kept technician's
// own booked stops the clock-only probes may leave out, because the whole route was just driven with the visit at its new
// hour, under this move's locks. Every other caller, or an hour that does not prove: no ids.
function proveMovedHour(trx, { options, row, techId, date, windowStart, windowEnd, excludeServiceIds }) {
  return pickerRoute.provePickerHour(trx, {
    asked: options.routeOffers === true && options.allowMakeRoom !== true && !row.visit_id,
    visit: row, date, windowStart, windowEnd, techId, excludeServiceIds, pin: () => rescheduleStopPin(trx, row.id, row),
  });
}

async function maybeApplyRescheduleMakeRoom(trx, {
  options, service, serviceId, keptTechId, newDateStr, updates, occupancyGateEnd, useArrivalWindows, sharedHourAllowed,
}) {
  if (!options?.allowMakeRoom) return;
  const { bookingMakeRoomMode } = require('./scheduling/booking-make-room');
  const { capacityEnabled } = require('./scheduling/policy');
  if (bookingMakeRoomMode() !== 'on' || capacityEnabled()
    || !keptTechId || !updates.window_start || !occupancyGateEnd
    || useArrivalWindows || sharedHourAllowed || service.visit_id) {
    throw Object.assign(new Error('That time is no longer open. Here are the latest available times.'), {
      statusCode: 409, isOperational: true, code: 'SLOT_TAKEN',
    });
  }
  const booking = require('../routes/booking');
  const {
    loadBookingConfig, bookingExpectedMinutes,
    bookingMakeRoomAdmit, bookingMakeRoomPlacement, bookingProspectiveService, bookingCapabilityRows,
  } = booking._internals;
  const { loadTechShifts } = require('./technician-eligibility');
  const { parseHHMM } = require('./scheduling/window-rules');
  const duration = Number(service.estimated_duration_minutes) > 0
    ? Number(service.estimated_duration_minutes)
    : (parseHHMM(occupancyGateEnd) - parseHHMM(updates.window_start) || 60);
  const point = await rescheduleStopPin(trx, serviceId, service);
  if (!point) {
    throw Object.assign(new Error('That time is no longer open. Here are the latest available times.'), {
      statusCode: 409, isOperational: true, code: 'SLOT_TAKEN',
    });
  }
  const [config, shiftOf, expectedMinutes] = await Promise.all([
    loadBookingConfig(),
    loadTechShifts(trx),
    bookingExpectedMinutes(trx, '', duration, {
      catalogServiceKey: service.service_key_snapshot || null,
      serviceType: service.service_type || null,
    }),
  ]);
  const zoneSlug = await require('./scheduling/zone-route-days').resolveZoneRouteDaySlug({ lat: point.lat, lng: point.lng, conn: trx });
  const serviceIdentity = service.service_type ? { serviceType: service.service_type } : null;
  const excludeServiceIds = [...new Set([String(serviceId), ...(options.excludeServiceIds || []).map(String)])];
  const { applyMakeRoomAtConfirm } = require('./scheduling/booking-make-room-accept');
  const res = await applyMakeRoomAtConfirm(trx, {
    date: newDateStr,
    startTime: updates.window_start,
    techId: keptTechId,
    durationMinutes: duration,
    point,
    candidateExpectedMinutes: expectedMinutes,
    prospectiveService: bookingProspectiveService({ serviceIdentity }),
    capabilityRows: bookingCapabilityRows({ serviceIdentity }),
    zoneSlug,
    excludeServiceIds,
    admit: bookingMakeRoomAdmit({ today: new Date(), duration, config, shiftOf, selfServeNotice: true, technicianId: keptTechId }),
    placement: bookingMakeRoomPlacement({ lat: point.lat, lng: point.lng, duration, candidateExpectedMinutes: expectedMinutes, excludeServiceIds, conn: trx }),
  });
  if (!res?.applied) {
    throw Object.assign(new Error('That time is no longer open. Here are the latest available times.'), {
      statusCode: 409, isOperational: true, code: 'SLOT_TAKEN',
    });
  }
}

async function probeMoveConflicts({
  conn, target, excludeServiceIds, options = {}, travel, arrivalExcludeServiceIds,
}) {
  if (!target.windowStart || !target.windowEnd) return { rows: [], snapshot: [] };
  const useArrivalWindows = options.overlapAdvisory === true
    && options.adminWindowRules === true && arrivalWindowRoutingEnabled();
  const canGraceRoute = (useArrivalWindows || options.placeInRoute === true) && target.allowArrivalGrace === true;
  const rows = await findConflictingVisits({
    db: conn,
    // Booked recruiting interviews are occupancy too (Codex #4623 r18 P1):
    // the customer reschedule commit runs under the shared date lock, so
    // this probe is what closes the race with an applicant booking that
    // landed after the availability read.
    includeInterviews: true,
    date: target.date,
    windowStart: target.windowStart,
    windowEnd: target.windowEnd,
    excludeServiceIds,
    excludeStatuses: [...NOT_A_ROUTE_STOP_STATUSES, 'completed'],
    ...(travel !== undefined ? { travel: { ...travel, allowArrivalGrace: canGraceRoute, serviceId: target.id } } : {}),
    // Second technician (GATE_MULTI_TECH_CONFIRM, hour or capacity mode, dark; owner
    // 2026-10-03, "Moves"): a move judges the route of the technician the row
    // is SAVED with — every caller builds `target.technicianId` from the
    // technician its own write carries (the kept one, the destination of a
    // reassignment, a swept occurrence's own) — so the technician's own
    // stops plus unassigned rows count and another technician's stop does
    // not. Unassigned (null) targets stay tech-blind. The scope is no longer
    // tied to capacityPlacement (which also switches on insertion placement):
    // the public reschedule's offers are tech-aware, and so is its commit
    // either way. `occupancyTechBlind` opts a caller out where the row does
    // NOT end on target.technicianId: the grouped-visit mover strips
    // technicianId from its members' moves and re-points them afterwards, so
    // a reassigning unit move probes tech-blind here exactly as its own
    // destination check does; the tech-out preview is likewise a deliberately
    // tech-blind selection gate. The occupancy probe ignores the option
    // while the gate is off.
    ...(options.occupancyTechBlind !== true && target.technicianId
      ? { technicianId: target.technicianId } : {}),
    ...(useArrivalWindows ? { arrivalWindow: {
      serviceId: target.id,
      technicianId: target.technicianId || null,
      changes: target.changes,
      // A staff move reads the road times its picker bought.
      roads: 'cache',
      ...(arrivalExcludeServiceIds ? { excludeServiceIds: arrivalExcludeServiceIds } : {}),
    } } : {}),
  });
  return { rows, snapshot: sortConflictSnapshot(rows.map((row) => conflictSnapshotItem(target, row))) };
}

function assertConflictSnapshot(actual, options) {
  if (!Object.prototype.hasOwnProperty.call(options, 'expectConflictSnapshot')) return;
  if (!conflictSnapshotsMatch(actual, options.expectConflictSnapshot)) throw conflictsChanged();
}

// Seasonal mosquito cadence lives in the seeder — single source of truth for
// the Feb-Oct walk, so this file's own nextRecurringDate cannot drift from it.
const { SEASONAL_FEB_OCT, seasonalFebOctDate, clampDateToSeason, clampDateToRound, customerPrefersNoWeekends, preferenceRowBlocksWeekends } = require('./recurring-appointment-seeder');
// Lawn 9x rounds (owner 2026-10-28): one visit in each of nine fixed rounds a
// year. A rescheduled round visit stays inside its own round.
const { LAWN_ROUNDS_9, lawnRoundDateFrom, roundOf, roundOrdinal, roundsRowMoveIsOneOff, datesMoveSeries } = require('./lawn-rounds');
const { clearOfBlackout } = require('./scheduling/blackout-nudge');

// Series sibling-projection clash horizon (rescheduleSeries): a shifted
// FUTURE occurrence only hard-aborts the sweep when its recomputed date
// lands within this many days of today. Beyond it the calendar is
// placeholder-land — the recurring seeder itself commits overlapping
// 12:00–13:00 placeholder rows months out, and auto-dispatch/admin re-place
// stops as their dates approach — so a far-future "clash" is not a real
// double-booking. Hard-aborting on one made most self-serve series
// reschedules impossible for customers with a second plan (2026-08-14 field
// report: every offered slot 409'd because a projection collided with a
// seeded placeholder 6 months out). The ANCHOR row — the visit the customer
// actually picked — is always hard-checked regardless of this horizon, as
// are siblings landing inside it, and so is ANY sibling whose occupant is
// not positively a seeded placeholder (isSeededPlaceholderRow). A
// beyond-horizon placeholder overlap commits at its cadence date WITHOUT a
// window (no occupancy — never two occupying rows) and is flagged
// (`conflicted`) so route callers can park an admin retiming notification.
const SERIES_SIBLING_CLASH_HORIZON_DAYS = Math.max(
  1,
  Number(process.env.REBOOKER_SIBLING_CLASH_HORIZON_DAYS) || 60
);

// How far ahead a staff series move reads one-off closed dates for the visits
// it re-dates (makeSeriesProjector). Weekly days off and closed holidays hold
// on every date whatever the horizon (scheduling/blackout-nudge.js).
const SERIES_CLOSED_DAYS_HORIZON_DAYS = 3 * 366;

// True when a projected sibling date is close enough to today that an
// occupancy overlap there is a real double-booking (see the horizon const).
function siblingClashWithinHorizon(dateStr) {
  const horizonEnd = etDateString(addETDays(new Date(), SERIES_SIBLING_CLASH_HORIZON_DAYS));
  return String(dateStr).split('T')[0] <= horizonEnd;
}

// A conflicting row is a SEEDED PLACEHOLDER — disposable for the
// beyond-horizon rule — only when it is positively identified as one: a
// recurring child the seeder wrote (is_recurring + recurring_parent_id)
// that is still `pending` and was never customer-confirmed, and is not a
// live estimate hold. Anything else on the window (a one-off booking, a
// confirmed/dispatched occurrence, a hold) is a real appointment and the
// series sweep must still abort on it regardless of horizon.
function isSeededPlaceholderRow(row) {
  return Boolean(row)
    && row.is_recurring === true
    && !!row.recurring_parent_id
    && row.status === 'pending'
    && !row.customer_confirmed
    && !row.reservation_expires_at;
}

// Patterns whose dates are month-anchored (nth-weekday semantics): a series
// re-anchor must recompute and persist recurring_nth/recurring_weekday from
// the new anchor date, or moving the anchor to a new weekday would keep
// projecting siblings on the OLD weekday. seasonal_feb_oct qualifies —
// seasonalFebOctDate resolves via the same nth/weekday month math. Exported
// for tests.
function isMonthBasedRecurrence(pattern) {
  return pattern === 'monthly_nth_weekday' || pattern === SEASONAL_FEB_OCT
    || !!MONTH_RECURRENCE_INTERVALS[pattern];
}

// Lawn rounds: true when a move would take a lawn_rounds_9 visit out of the
// round it sits in. A round that has already ended (a missed visit being
// rebooked) is the office's to place, so it is not held to its round. Exported
// for tests.
function leavesOwnRound(pattern, currentDate, targetDate, today = etDateString()) {
  if (pattern !== LAWN_ROUNDS_9) return false;
  const round = roundOf(currentDate);
  if (!round || round.end < today) return false;
  const target = String(targetDate || '').split('T')[0];
  return !!target && (target < round.start || target > round.end);
}

const OUT_OF_ROUND_MESSAGE = 'This lawn visit has to stay inside its round. Contact the office if you need a different date.';

const MONTH_RECURRENCE_INTERVALS = {
  monthly: 1, bimonthly: 2, quarterly: 3, triannual: 4,
  semiannual: 6, biannual: 6, annual: 12, yearly: 12,
};

const RESCHEDULABLE_STATUSES = new Set(['pending', 'confirmed', 'rescheduled']);

// Live lifecycle states a staff-initiated reschedule may override via
// options.allowLive (rain starts while en route, customer calls to push
// the visit while the tech is on site). Terminal states (completed /
// cancelled / skipped) stay non-reschedulable on every path.
const LIVE_OVERRIDE_STATUSES = new Set(['en_route', 'on_site']);

// Collective series moves (owner rulings 2026-07-30 "the schedule follows the
// last treatment" + 2026-08-28 "any and all recurring appts move with their
// sister appts"): once GATE_ADMIN_COLLECTIVE_MOVE is on, EVERY date move of a
// cadence visit that reaches reschedule() shifts its future siblings too —
// the choke point in reschedule() delegates to rescheduleSeries, so each
// caller (dispatch drag, edit modal, SMS reply, IB tool, …) inherits the rule
// instead of re-implementing it. Callers whose moves are NOT intent
// (auto-dispatch nudges) or that govern series scope themselves (rain-out's
// post-series fallback, the customer web page's disclosed scope) pass
// options.seriesPolicy = 'single'. Kill = unset the gate.
function collectiveMoveGateOn() {
  return process.env.GATE_ADMIN_COLLECTIVE_MOVE === 'true';
}

// The ONE decision "this move of this row is a series move": the collective
// gate is on, the row is a cadence visit, and the move is not a lawn rounds
// one-off (size rule, owner 2026-10-31: 7 days or fewer inside the round,
// measured from the regular date). Every staff and tool surface that moves,
// previews or acknowledges a date move asks this, so they agree by
// construction. A row that lacks recurring_pattern is never a one-off (series,
// as before). A same-date target is not a one-off either: the caller keeps its
// own date-change test, and the choke point must still reach a series retry's
// replay.
function movesAsSeries(row, newDate) {
  return collectiveMoveGateOn() && row?.is_recurring === true && !roundsRowMoveIsOneOff(row, newDate);
}

// options.expectScope ('single' | 'series'): the scope a caller showed or decided before it called the rebooker. The
// rebooker judges the same decision (movesAsSeries) on the row it moves; a different answer means the plan changed
// under the caller (a series re-anchor moved a date exception's cadence date, the gate flipped), so nothing moves.
// Pass it only with a DATE change. Same shape as the public reschedule page's pin.
function scopeChangedError() {
  return Object.assign(new Error('The scheduling details for your plan just updated — please review the latest options.'), {
    statusCode: 409, isOperational: true, code: 'SCOPE_CHANGED',
  });
}

// GATE_SERIES_MOVE_CARRIES_VISIT (owner ruling 2026-10-01: a pest visit riding
// a lawn visit is ONE appointment — when either moves, both move). When true
// for this caller, a series sweep that reaches an occurrence sitting in a
// grouped visit carries every live partner row to the new stop INSIDE the
// sweep's own transaction (carryVisitPartners in rescheduleSeries) instead of
// refusing with VISIT_SERIES_MOVE_UNSUPPORTED. STAFF only: a customer-facing
// or automatic initiator keeps today's refusal, as do an explicit single-row
// member move and a reviewed (conflict-snapshot) move.
const SERIES_CARRY_STAFF_INITIATORS = new Set(['admin', 'tech']);
function seriesCarriesVisitFor(initiatedBy, options = {}) {
  if (options.visitPolicy === 'single') return false;
  // A reviewed move (call reschedule Apply) approved a conflict snapshot
  // that never included partner rows — it keeps today's refusal.
  if (Object.prototype.hasOwnProperty.call(options, 'expectConflictSnapshot')) return false;
  // A surface that promised not to move grouped stops (the edit modal, which
  // saves other fields before its series move) opts out explicitly: a stop
  // grouped after its preflight is then refused, never carried undisclosed.
  if (options.carryVisit === false) return false;
  // Quick Move (rain-out) never carries: a grouped anchor's series shift is
  // refused and rain-out falls back to the unit mover, which moves the whole
  // stop together for this visit with its own stop-level text and reminder
  // sync, and parks the series for review — its existing, reviewed path.
  if (options.sourceSurface === 'quick_move') return false;
  // An explicit STAFF allowlist (the board, edit modal and IB moves run as
  // 'admin'; Quick Move as 'tech' or 'admin'): every automatic or
  // customer-driven initiator — ai_call_pipeline, auto_dispatch, customer* —
  // keeps the refusal.
  if (!SERIES_CARRY_STAFF_INITIATORS.has(String(initiatedBy || ''))) return false;
  return require('../config/feature-gates').seriesMoveCarriesVisitLive();
}

function dateOnly(v) {
  if (v == null || v === '') return null;
  return String(v instanceof Date ? v.toISOString() : v).slice(0, 10);
}

// Whole calendar days between two YYYY-MM-DD strings (UTC-anchored so DST
// never yields a fractional day) — the delta a date exception shifts by.
// A cadence row's position in its series: the cadence date it deviated
// from when it is a date exception, else its own date.
function seriesPosition(row) {
  return dateOnly(row.date_exception === true && row.date_exception_cadence_date
    ? row.date_exception_cadence_date
    : row.scheduled_date);
}

function calendarDaysBetween(fromStr, toStr) {
  const [fy, fm, fd] = String(fromStr).split('-').map(Number);
  const [ty, tm, td] = String(toStr).split('-').map(Number);
  return Math.round((Date.UTC(ty, tm - 1, td) - Date.UTC(fy, fm - 1, fd)) / 86400000);
}

// Everything a later Undo needs to put a row back exactly as it was (restore
// recorded state, never a negative delta) — plus updated_at, the version stamp
// that lets Undo refuse a row somebody edited after the move.
const SERIES_MOVE_SNAPSHOT_COLUMNS = [
  'scheduled_date', 'window_start', 'window_end', 'status', 'technician_id',
  'route_order', 'time_window', 'window_display', 'track_token_expires_at', 'recurring_dispatch_due_date',
  'date_exception', 'date_exception_source', 'date_exception_at', 'date_exception_cadence_date', 'updated_at',
];

// The columns a this-visit-only DATE move of a cadence row stamps (staff,
// customer, SMS reply, IB tool, bulk board move — every raw mover uses this
// same stamp): the row is a deliberate exception to its series, and its
// cadence POSITION is the date it deviated from — kept across repeated
// single moves so the sweep still orders it by where it belongs in the
// series. Auto-dispatch nudges are placement, not intent: no stamp (except on a
// plan's first visit, below).
// The two automatic night writers: auto-dispatch and the day re-plan (services/day-replan, owner 2026-11-03). Neither
// is a person's choice of date or time, so neither stamps a date exception, ends a customer-pick hand-off, or resets the
// recurring due date; both fail closed on an unreadable blackout list.
const { assertAutomatedVisitMovesAllowed } = require('./scheduling/visit-promise-chokepoint');

function buildSeriesChokepointRequests(siblings, startIdx, preservedFutureIds, projectOccurrenceDate, newWindow) {
  const requests = [];
  for (let i = startIdx; i < siblings.length; i += 1) {
    const sib = siblings[i];
    if (!RESCHEDULABLE_STATUSES.has(sib.status)) continue;
    if (i > startIdx && preservedFutureIds.has(String(sib.id))) continue;
    const isAnchor = i === startIdx;
    const targetDate = isAnchor ? dateOnly(projectOccurrenceDate(0, sib)) : dateOnly(projectOccurrenceDate(i - startIdx, sib));
    const windowStart = isAnchor ? (newWindow?.start ?? sib.window_start) : sib.window_start;
    requests.push({ id: sib.id, date: targetDate, windowStart });
  }
  return requests;
}

const isNightWriter = (initiatedBy) => initiatedBy === 'auto_dispatch' || initiatedBy === 'day_replan';

// One exception (owner 2026-11-26, the night run moves a plan's first visit): a night writer's day move of the PARENT row
// stamps it too. The parent's cadence position (seriesCadencePosition) is the plan's round anchor when none is stored and the
// base its children are read against, so an unstamped move would shift every later round and top-up. The stamp keeps the
// position at the date the parent left.
const isParentRow = (row) => row.recurring_parent_id == null;
function dateExceptionStamp(row, source) {
  if (!row || row.is_recurring !== true || (isNightWriter(source) && !isParentRow(row))) return {};
  return {
    date_exception: true,
    date_exception_source: source,
    date_exception_at: new Date(),
    date_exception_cadence_date: row.date_exception === true && row.date_exception_cadence_date
      ? dateOnly(row.date_exception_cadence_date)
      : dateOnly(row.scheduled_date),
  };
}
// The stamp for a this-visit-only DATE move that a caller writes itself, outside the rebooker (Edit modal, bulk move,
// Intelligence Bar). That caller decided "single"; judged on the row it holds (locked or CAS-pinned), a move the rebooker
// would run as a series move is refused with SCOPE_CHANGED instead of silently shifting nothing. Date-changing moves only.
function singleMoveStamp(row, newDate, source) {
  if (movesAsSeries(row, newDate)) throw scopeChangedError();
  return dateExceptionStamp(row, source);
}
const DATE_EXCEPTION_CLEAR = {
  date_exception: false, date_exception_source: null, date_exception_at: null, date_exception_cadence_date: null,
};
const hasFieldWork = (row) => Boolean(row && (row.arrived_at || row.completed_at || row.check_in_time || row.actual_start_time));

function seriesMoveFieldWorkIds(siblings, carry) {
  const partners = carry?.byVisit ? [...carry.byVisit.values()].flatMap((e) => e?.partners || []) : [];
  return new Set([...(Array.isArray(siblings) ? siblings : []), ...partners].filter(hasFieldWork).map((r) => String(r.id)));
}

function snapshotRow(row) {
  const out = {};
  for (const col of SERIES_MOVE_SNAPSHOT_COLUMNS) {
    const v = row[col];
    if (v instanceof Date) {
      out[col] = ['scheduled_date', 'recurring_dispatch_due_date'].includes(col) ? v.toISOString().slice(0, 10) : v.toISOString();
    } else if (v && typeof v === 'object') {
      // A knex Raw (track_token_expires_at is computed in SQL) is an
      // expression, not a value — the persisted value comes back through
      // RETURNING and overlays this; null only when the driver returned none.
      out[col] = null;
    } else {
      out[col] = v === undefined ? null : v;
    }
  }
  return out;
}

// Series retry identity. A client-minted operationKey wins. Without one the
// key is derived from IMMUTABLE request data — this anchor, the target date,
// the requested start — never from the anchor's current date (which already
// equals the target once the first attempt committed, so a retry would mint
// a different key and shift/skip wrongly). Derived keys are honored only
// within a short retry horizon: a genuine later move of the same visit to
// the same slot is a new action, and its predecessor with that key is marked
// superseded before the new row claims the unique index.
const SERIES_RETRY_HORIZON_MS = 10 * 60 * 1000;
function seriesOperationKey(serviceId, newDate, newWindow, options = {}) {
  const win = parseWindow(newWindow);
  const hm = (t) => (t ? String(t).slice(0, 5) : '-');
  // Every request dimension the move writes — date, start AND end (an
  // end-only correction to a just-moved slot is a different request), plus
  // an explicit anchor clear — so only a true repeat matches. Stored on the
  // row as request_key; a client-minted operation_key replays only the
  // identical request.
  // …and the requested technician when the caller chose one (the customer
  // self-serve path validates a specific tech's slot): two requests for the
  // same slot with different techs are different requests, never a replay
  // (hook r27 P1).
  // Presence-encoded: an explicit `technicianId: null` (unassign) is a
  // request of its own, distinct from an omitted technician (codex r16 P2).
  const techRequested = Object.prototype.hasOwnProperty.call(options, 'technicianId');
  const techKey = techRequested ? `:tech=${options.technicianId ? String(options.technicianId) : '-'}` : '';
  const confirmationKey = options.pendingConfirmation === true ? ':pending' : '';
  // …and the office's "customer asked for this time" box, which the anchor's UPDATE records (time-promise moveIntentFor):
  // the same slot with the box flipped is a different request (local audit 2026-11-22). Only a ticked box adds to the key,
  // so an unticked request keeps the key it had before this field existed (a retry across the deploy still replays).
  const askedKey = `${options.customerAskedTime === true ? ':asked=1' : ''}${options.releaseStaffLock === true ? ':unlock' : ''}`;
  const requestKey = `${serviceId}:${dateOnly(newDate)}:${hm(win.start)}:${hm(win.end)}${options.clearAnchorWindow === true ? ':clear' : ''}${confirmationKey}${techKey}${askedKey}`;
  const technician = techRequested ? { id: options.technicianId ? String(options.technicianId) : null } : null;
  if (typeof options.operationKey === 'string' && options.operationKey) {
    return { key: options.operationKey, derived: false, requestKey, technician };
  }
  return { key: requestKey, derived: true, requestKey, technician };
}
// A replay additionally requires the anchor to still sit exactly where the
// committed move left it (date + window from its recorded occurrence).
// When the request named a technician, the committed landing must carry
// that technician too (the anchor row's after-snapshot) and the anchor must
// still be assigned to them — a move that landed with another tech is not
// this request's result.
// Technician-initiated series move (expectAnchor.technician_id, set only by the
// tech-portal Quick Move): the shift writes every swept future occurrence and
// every carried visit partner, so EVERY one of those locked rows must belong
// to the requesting technician — a technician moves their OWN visits, never
// another technician's follower in a mixed-assignee series. Judged on the
// locked rows, before any write. No pin (every admin/customer caller) = inert.
// Refusal is the same 409 SLOT_TAKEN the anchor pin throws, so the caller's
// single-visit fallback moves the technician's own anchor alone.
// `movesWholePlan` (admin portal, services/tech-move-series.js) moves the later visits whoever has them.
function assertSeriesWriteSetOwnedBy(expectAnchor, writeRows, movesWholePlan) {
  if (movesWholePlan || !expectAnchor || !Object.prototype.hasOwnProperty.call(expectAnchor, 'technician_id')) return;
  const owner = String(expectAnchor.technician_id || '');
  if (writeRows.every((row) => String(row.technician_id || '') === owner)) return;
  throw Object.assign(new Error('Cannot reschedule — appointment changed concurrently'), {
    statusCode: 409,
    isOperational: true,
    code: 'SLOT_TAKEN',
  });
}

function priorStillCurrent(prior, service, technician = null) {
  const occ = (prior.result?.rescheduledOccurrences || []).find((o) => String(o.id) === String(service.id))
    || (Array.isArray(prior.rows) ? prior.rows.find((r) => String(r.id) === String(service.id)) : null);
  const after = occ ? { date: occ.date ?? occ.after?.scheduled_date, start: occ.windowStart ?? occ.after?.window_start, end: occ.windowEnd ?? occ.after?.window_end } : null;
  if (!after) return false;
  const hm = (t) => (t ? String(t).slice(0, 5) : null);
  if (technician) {
    // Requested (possibly an explicit unassign): the landing and the live
    // anchor must carry exactly that assignment.
    const anchorRow = Array.isArray(prior.rows) ? prior.rows.find((r) => String(r.id) === String(service.id)) : null;
    const landedTech = anchorRow?.after?.technician_id ?? null;
    const want = technician.id ?? '';
    if (String(landedTech ?? '') !== String(want) || String(service.technician_id ?? '') !== String(want)) return false;
  }
  return dateOnly(after.date) === dateOnly(service.scheduled_date)
    && hm(after.start) === hm(service.window_start)
    && hm(after.end) === hm(service.window_end);
}
// A derived-key match whose anchor has since changed is a STALE retry: it
// must never fall through and apply its old window as a single edit.
// `observed` (optional out-param): receives the newest committed row the
// lookup saw (or null) BEFORE any decision, so a later transactional
// conflict can tell a row committed concurrently with this attempt from
// the row this attempt already judged (see findConcurrentSeriesMoveWinner).
async function findPriorSeriesMove(conn, serviceId, { key, derived, requestKey, technician = null }, service = null, newDate = null, expect = null, observed = null) {
  const q = conn('series_moves').where({ anchor_service_id: serviceId, operation_key: key, status: 'committed' });
  if (derived) q.where('created_at', '>', new Date(Date.now() - SERIES_RETRY_HORIZON_MS));
  const prior = await q.orderBy('created_at', 'desc').first();
  if (observed) observed.row = prior || null;
  if (!prior) return null;
  // A client key bound to a DIFFERENT request (other target date, other
  // window, a clear) is a caller bug, never a silent replay of the earlier
  // move — checked before the still-current fence so the caller learns the
  // real reason.
  if ((newDate && prior.new_date && dateOnly(prior.new_date) !== dateOnly(newDate))
    || (requestKey && prior.request_key && prior.request_key !== requestKey)) {
    throw Object.assign(new Error('This operation key was already used for a different move of this appointment'), {
      statusCode: 409,
      isOperational: true,
      code: 'OPERATION_KEY_REUSED',
    });
  }
  if (service && !priorStillCurrent(prior, service, technician)) {
    // The anchor no longer sits where the prior move left it. Two cases share
    // this shape: a STALE retry of the prior move (dangerous — its window is
    // obsolete) and a LEGITIMATE new move back to the same slot (A→B, B→C,
    // C→B within the horizon). The caller's scheduling pin tells them apart:
    // a request observed at the prior's ORIGINAL date is the old attempt; a
    // request observed anywhere else is a new action on the current state,
    // which proceeds (its row supersedes the prior). No pin → stay safe.
    const observedDate = expect && expect.scheduled_date ? dateOnly(expect.scheduled_date) : null;
    const observedElsewhere = observedDate && prior.original_date && observedDate !== dateOnly(prior.original_date);
    if (derived && observedElsewhere) return null;
    // A completed ROUND TRIP (A→B, B→A, A→B within the horizon) is observed
    // at the prior's origin too — but the anchor left that prior's landing
    // by a LATER committed move of its own, so the prior is history this
    // request walks past, not this request's earlier attempt (codex r10).
    // Still pinned: the trx's expectAnchor fence refuses the request if the
    // anchor is no longer where it was observed. No pin → stay safe.
    if (derived && observedDate && prior.created_at) {
      const later = await conn('series_moves')
        .where({ anchor_service_id: serviceId, status: 'committed' })
        .where('created_at', '>', prior.created_at)
        .first('id');
      if (later) return null;
    }
    throw Object.assign(new Error('This move was already applied and the visit has changed since — reload and check the schedule before moving it again'), {
      statusCode: 409,
      isOperational: true,
      code: 'SERIES_MOVE_STALE',
    });
  }
  return prior;
}

// After a transactional conflict (CAS 409 / unique 23505): the row this
// attempt may replay is ONLY the concurrent winner of the SAME request —
// committed after the row the pre-transaction lookup already judged (an
// older row under this key is that judged row: superseded, or the
// A→B row a legitimate C→B return move deliberately walked past), bound
// to this exact request, and with the anchor still sitting where it left
// it (a fresh read — the pre-move snapshot is stale by definition here).
// Anything else means the caller's move did NOT happen: the real error
// propagates instead of a success report for a slot the anchor never
// reached.
async function findConcurrentSeriesMoveWinner(conn, serviceId, opKey, observedPrior) {
  const q = conn('series_moves').where({ anchor_service_id: serviceId, operation_key: opKey.key, status: 'committed' });
  if (opKey.derived) q.where('created_at', '>', new Date(Date.now() - SERIES_RETRY_HORIZON_MS));
  if (observedPrior?.created_at) q.where('created_at', '>', observedPrior.created_at);
  const winner = await q.orderBy('created_at', 'desc').first();
  if (!winner) return null;
  if (observedPrior && String(winner.id) === String(observedPrior.id)) return null;
  if (opKey.requestKey && winner.request_key && winner.request_key !== opKey.requestKey) return null;
  const fresh = await conn('scheduled_services').where({ id: serviceId }).first('id', 'scheduled_date', 'window_start', 'window_end', 'technician_id');
  if (!fresh || !priorStillCurrent(winner, fresh, opKey.technician)) return null;
  return winner;
}

// Idempotent post-commit cleanup a replay of a committed move must still
// perform (the original pass may have died right after its commit): a live
// anchor's tech_status pointer release (conditional on the pointer still
// targeting this job) and the customer tracker refresh. The non-idempotent
// follow-up shift is inside the move trx, so a replay never repeats it.
// Covers every row the move REWOUND — a live anchor, and any anchor or
// sibling whose tracker evidence (needsLifecycleRewind) was reset — from
// the result's rewoundIds, not only the anchor's old status: a pass that
// died between the commit and its post-commit loop left those techs pinned
// and trackers stale too (codex r10 P1). Also run by the reconciler.
// Stamps series_moves.cleanup_done_at once every rewound row's tech pointer
// is released (best-effort marker write; the reconciler keys on it).
async function markSeriesCleanupDone(seriesMoveId, ok) {
  if (!seriesMoveId || !ok) return;
  try {
    await db('series_moves').where({ id: seriesMoveId }).whereNull('cleanup_done_at').update({ cleanup_done_at: db.fn.now() });
  } catch (err) {
    logger.warn(`[rebooker] series_moves cleanup_done_at stamp failed for ${seriesMoveId}: ${err.message}`);
  }
}
// Returns true when every cleanup landed (and stamps cleanup_done_at);
// false leaves the operation reconcilable.
async function replaySeriesMoveCleanup(prior) {
  const rows = Array.isArray(prior.rows) ? prior.rows : [];
  const rewound = new Set((prior.result?.rewoundIds || []).map(String));
  const anchor = rows.find((r) => r.anchor);
  let ok = true;
  if (anchor && (LIVE_OVERRIDE_STATUSES.has(String(anchor.before?.status)) || rewound.has(String(anchor.id)))) {
    const techId = anchor.before?.technician_id || null;
    if (techId) {
      try {
        await clearTechCurrentJob({ tech_id: techId, current_job_id: anchor.id, status: 'idle' });
      } catch (err) {
        ok = false;
        logger.error(`[rebooker] tech_status clear on series replay failed for ${anchor.id}: ${err.message}`);
      }
    }
    emitCustomerJobRefresh(
      { id: anchor.id, customer_id: prior.customer_id },
      String(anchor.after?.status ?? 'confirmed'),
    );
  }
  for (const row of rows) {
    if (row.anchor || !rewound.has(String(row.id))) continue;
    const status = String(row.after?.status ?? row.before?.status ?? 'confirmed');
    try {
      const out = await applyLiveMovePostCommitEffects(
        { id: row.id, customer_id: prior.customer_id, technician_id: row.before?.technician_id || null, status },
        { toStatus: status },
      );
      if (out && out.techCleared === false) ok = false;
    } catch (err) {
      ok = false;
      logger.error(`[rebooker] track-rewind cleanup on series replay failed for sibling ${row.id}: ${err.message}`);
    }
  }
  if (rewound.size || (anchor && LIVE_OVERRIDE_STATUSES.has(String(anchor.before?.status)))) await markSeriesCleanupDone(prior.id, ok);
  return ok;
}

// What an operation_key replay hands back for a committed move: the result
// stored WITH the row in the move transaction, or — for a row whose result
// column is somehow empty — the same occurrence list rebuilt from the
// per-row snapshots, so a replaying caller can always run its effects.
function replaySeriesMoveResult(prior, requestedDate) {
  // A key is bound to ONE move: the same key with a different target is a
  // caller bug, never a silent replay of the earlier move's occurrences.
  if (requestedDate && dateOnly(prior.new_date) !== dateOnly(requestedDate)) {
    throw Object.assign(new Error('This operation key was already used for a different move of this appointment'), {
      statusCode: 409,
      isOperational: true,
      code: 'OPERATION_KEY_REUSED',
    });
  }
  const base = prior.result && typeof prior.result === 'object'
    ? prior.result
    : (() => {
      const rows = Array.isArray(prior.rows) ? prior.rows : [];
      // Carried visit partners (partner: true) are another series' rows — the
      // cadence occurrence list never names them.
      const rescheduledOccurrences = rows.filter((r) => !r.partner).map((r) => ({
        id: r.id,
        date: r.after?.scheduled_date ?? null,
        windowStart: r.after?.window_start ?? null,
        windowEnd: r.after?.window_end ?? null,
        conflicted: !r.after?.recurring_dispatch_due_date && !!(r.before?.window_start && !r.after?.window_start),
        awaitingPlacement: !!r.after?.recurring_dispatch_due_date && !r.after?.window_start,
      }));
      return {
        success: true,
        originalDate: prior.original_date,
        newDate: prior.new_date,
        occurrencesRescheduled: rescheduledOccurrences.length,
        rescheduledOccurrences,
        deltaDays: prior.delta_days,
        skippedCount: prior.skipped_count,
        exceptionCount: prior.exception_count,
      };
    })();
  // A replay carries the ORIGINAL operation's notification intent — the
  // retry's own notifyCustomer is not what this move was recorded with
  // (codex r13 P2).
  return { ...base, seriesMoveId: prior.id, replayed: true, notifyRequested: prior.notify_requested === true };
}

// An operation-key replay returns before the live path's quality refresh,
// so the vacated and destination tech-days of the durable prior move would
// stay stale whenever the original process died between its commit and its
// refresh — exactly the recovery these replays exist for (codex #4295 r4
// P2). Derive both sides of every row from the prior move and hand them to
// the caller's Set, or refresh inline when no batch owns the refresh.
async function replaySeriesMoveWithQuality(prior, requestedDate, serviceId, options = {}) {
  const result = replaySeriesMoveResult(prior, requestedDate);
  const rows = Array.isArray(prior.rows) ? prior.rows : [];
  const dates = [...new Set([
    dateOnly(prior.original_date), dateOnly(prior.new_date),
    ...rows.flatMap((r) => [dateOnly(r.before?.scheduled_date), dateOnly(r.after?.scheduled_date)]),
  ].filter(Boolean))];
  if (options.qualityDates) {
    for (const date of dates) options.qualityDates.add(date);
  } else if (dates.length) {
    await require('./scheduling/quality-after-change').refreshScheduleQualityAfterChange({ jobId: serviceId, dates });
  }
  return result;
}

// Telemetry + audit for a series shift that did NOT commit (written outside
// the rolled-back transaction, best-effort): the un-gate review reads
// rollback/failure counts from the same table as the successes.
async function recordFailedSeriesMove(fields, err) {
  try {
    await db('series_moves').insert({
      id: crypto.randomUUID(),
      ...fields,
      status: 'failed',
      error: String(err?.message || err).slice(0, 2000),
    });
  } catch (recordErr) {
    logger.warn(`[rebooker] failed series_moves record not written for ${fields.anchor_service_id}: ${recordErr.message}`);
  }
}

// Quick Move "let the customer pick a day": a
// staff or customer move that GIVES a handed-off visit a time ends the hand-off.
// A move that leaves it with no window (a date-only move, or a series sweep that
// keeps a sibling windowless) chose no time: the hand-off stands, so its texted
// link and the Auto-Dispatch wait keep working. An Auto-Dispatch placement keeps
// the marker so the later 72-hour reminder can tell the customer the visit was
// booked for them. Not gated: a row without the marker adds nothing.
function customerPickEnd(row, initiatedBy, landedWindowStart) {
  return row && row.customer_pick_by && !isNightWriter(initiatedBy) && landedWindowStart
    ? { customer_pick_by: null } : {};
}

// Tracker-lifecycle rewind applied when a live job is force-rescheduled.
// track_state returns to 'scheduled' so En Route can fire again on the
// new day, track_sms_sent_at clears so the en-route SMS re-sends, and
// the arrival/start timestamps clear so duration capture on the new
// visit doesn't measure from the abandoned attempt (a stale arrived_at
// would make buildCompletionLifecycleUpdates compute a days-long
// service time).
const LIVE_LIFECYCLE_RESET = {
  track_state: 'scheduled',
  en_route_at: null,
  arrived_at: null,
  actual_start_time: null,
  check_in_time: null,
  track_sms_sent_at: null,
  // Clear the arrival-SMS guard too, mirroring track_sms_sent_at, so the
  // "tech has arrived" text can re-send when the rescheduled visit arrives.
  arrival_sms_sent_at: null,
};

// Live TRACK states the rewind test recognizes alongside the operational
// statuses above. `status` alone under-detects: the manual En Route taps
// advance track_state and stamp lifecycle columns WITHOUT syncing status
// (track-transitions' syncOperationalStatus is opt-in and only the geofence
// handler passes it), and a partially-rewound row can carry stale stamps
// under a pending/rescheduled status. A moved row keeping any of this
// evidence makes the new day's markEnRoute a silent no-op — no en_route_at,
// no track SMS — and leaks the aborted attempt's timestamps into the
// customer report's visit timeline (live incident 2026-08-11).
const LIVE_TRACK_STATES = new Set(['en_route', 'on_property']);

// Observed tracker/lifecycle snapshot for a mover's CAS. track_state alone
// is not enough: markOnProperty can add lifecycle timestamps to an
// already-on_property row, and the en-route SMS completion stamps
// track_sms_sent_at without changing state — a mover matching only
// track_state could reset the row from a stale snapshot and still let an
// old-attempt guard write land afterward, suppressing the new attempt's
// text. Matching the full observed snapshot makes ANY concurrent lifecycle
// write miss the move instead. Applied to the query builder (not a plain
// where-object) because timestamptz equality needs ms truncation on BOTH
// sides: node-postgres round-trips Dates at millisecond precision while
// rows written by SQL now() carry microseconds — a naive equality would
// NEVER match those and every move would false-conflict (same pattern as
// estimate-public's date_trunc CAS).
const TRACK_CAS_TIMESTAMP_COLUMNS = [
  'en_route_at', 'arrived_at', 'actual_start_time', 'check_in_time',
  'track_sms_sent_at', 'arrival_sms_sent_at',
];
// It also pins the size-rule inputs (pattern, date exception, its cadence date) of a row that carries them: the
// single-versus-series decision (movesAsSeries) was made on the observed row, so a series re-anchor that changed them
// since makes the write miss and surface the concurrent-change conflict. Every direct mover shares this CAS.
const SIZE_RULE_CAS_COLUMNS = ['recurring_pattern', 'date_exception', 'date_exception_cadence_date'];
function applyTrackLifecycleCas(query, row = {}) {
  query.where({
    track_state: row.track_state ?? null,
    ...Object.fromEntries(SIZE_RULE_CAS_COLUMNS.filter((col) => col in row)
      .map((col) => [col, col === 'date_exception_cadence_date' ? dateOnly(row[col]) : row[col] ?? null])),
  });
  for (const col of TRACK_CAS_TIMESTAMP_COLUMNS) {
    const value = row[col];
    if (value == null) {
      query.whereNull(col);
    } else {
      query.whereRaw(
        `date_trunc('milliseconds', ??) = date_trunc('milliseconds', ?::timestamptz)`,
        [col, new Date(value)],
      );
    }
  }
  return query;
}

// Should a date move rewind this row's tracker lifecycle? True on live
// operational status, live track_state, or any leftover lifecycle stamp.
// Callers gate movability separately (terminal rows never reach this).
function needsLifecycleRewind(service = {}) {
  if (LIVE_OVERRIDE_STATUSES.has(service.status)) return true;
  if (LIVE_TRACK_STATES.has(service.track_state)) return true;
  return Boolean(
    service.en_route_at
    || service.arrived_at
    || service.actual_start_time
    || service.check_in_time
    // Leftover SMS guards count too: a partial reset can clear the
    // timestamps but keep track_sms_sent_at / arrival_sms_sent_at, and a
    // moved row keeping them silently suppresses the new day's en-route
    // and arrival texts.
    || service.track_sms_sent_at
    || service.arrival_sms_sent_at,
  );
}

// GATE_SERIES_MOVE_CARRIES_VISIT — a carried partner's own recurring plan:
// its parent, or the row itself when it is a plan's template root.
function partnerSeriesRoot(partner) {
  return partner.recurring_parent_id || (partner.is_recurring === true ? partner.id : null);
}

// The date-exception patch for a carried partner landing on `dateStr`: a
// one-off exception carried back onto its own cadence date rejoins the
// cadence (the sweep's own rejoin rule); anything else is stamped as a
// one-off, so the partner plan's cadence never shifts.
function partnerExceptionPatch(partner, dateStr, initiatedBy) {
  if (partner.date_exception === true && partner.date_exception_cadence_date
    && dateOnly(partner.date_exception_cadence_date) === dateStr) {
    return DATE_EXCEPTION_CLEAR;
  }
  return dateExceptionStamp(partner, initiatedBy);
}

// Whether the planner shifted a carried partner's window to a new slot.
function partnerWindowChanges(partner, target) {
  if (!target || !target.shifted) return false;
  return hhmm(target.start) !== hhmm(partner.window_start) || hhmm(target.end) !== hhmm(partner.window_end);
}

// The write a carried partner gets, or null when it already sits where the
// stop lands. `target` is planMemberTargets' row for it (window shifted by the
// anchor's start delta, else kept); `techOverride` is undefined unless the
// move reassigned the anchor. Like a swept sibling, a partner keeps its own
// status — only a live row that is rewound lands back on 'confirmed'.
function planPartnerUpdate({ partner, target, date, dateStr, techOverride, initiatedBy, now }) {
  const partnerDateChanges = dateOnly(partner.scheduled_date) !== dateStr;
  const techChanges = techOverride !== undefined && (techOverride || null) !== (partner.technician_id || null);
  const shifted = !!target && target.shifted;
  if (!partnerDateChanges && !partnerWindowChanges(partner, target) && !techChanges) return null;
  const liveStatus = LIVE_OVERRIDE_STATUSES.has(partner.status);
  const partnerRewound = liveStatus || (partnerDateChanges && needsLifecycleRewind(partner));
  const pUpdate = {
    scheduled_date: date,
    window_start: shifted ? target.start : partner.window_start,
    window_end: shifted ? target.end : partner.window_end,
    status: liveStatus ? 'confirmed' : partner.status,
    updated_at: now,
    ...(partnerRewound ? LIVE_LIFECYCLE_RESET : {}),
    ...(partnerDateChanges ? { route_order: null, ...partnerExceptionPatch(partner, dateStr, initiatedBy) } : {}),
    ...(techOverride !== undefined ? { technician_id: techOverride } : {}),
    ...(techChanges ? { route_order: null } : {}),
  };
  const keptTech = techOverride !== undefined ? techOverride : (partner.technician_id || null);
  return { pUpdate, partnerDateChanges, techChanges, keptTech, liveStatus, partnerRewound };
}

// Each carried member's target at the occurrence's new stop (the unit
// mover's own planner): only a start that actually moved shifts the partners
// (by the anchor's own delta); a date-only landing keeps each partner's
// window. A windowless landing (cleared anchor / parked sibling) keeps them
// too — a windowless row connects to any stop.
function planCarriedTargets(vg, sib, entry, updateData, dateStr) {
  const startMoved = !!updateData.window_start && hhmm(updateData.window_start) !== hhmm(sib.window_start);
  return vg.planMemberTargets({
    members: [sib, ...entry.partners],
    primary: sib,
    visitWindowStart: entry.visit ? entry.visit.window_start : null,
    win: startMoved ? { start: updateData.window_start, end: updateData.window_end } : { start: null, end: null },
    newDateStr: dateStr,
  });
}

// Whether a grouped visit can ride its swept occurrence: exactly one swept
// row in the visit (one visit, one stop — two occurrences of one series
// cannot share it) with at least one partner, and every partner movable (the
// unit mover's own rule) and still at this stop. Throws the refusal.
function assertPartnersCanRide({ sweptInVisit, partners, visit, customerId, allowLive, vg }) {
  if (sweptInVisit.length !== 1 || !partners.length) {
    throw Object.assign(new Error('This series includes a service grouped with another at the same stop — move that stop from the schedule (this visit only), or separate the services first.'), { statusCode: 409, code: 'VISIT_SERIES_MOVE_UNSUPPORTED', isOperational: true });
  }
  const occ = sweptInVisit[0];
  // The swept occurrence itself must be on the visit's own tuple too (its
  // series is read for the anchor's customer): never carry partners of a
  // visit that belongs to another customer.
  if (!visit || !vg.rowStillAtVisitStop({ ...occ, customer_id: occ.customer_id ?? customerId }, visit, partners)) {
    throw Object.assign(new Error('This series includes a service grouped with another at the same stop — move that stop from the schedule (this visit only), or separate the services first.'), { statusCode: 409, code: 'VISIT_SERIES_MOVE_UNSUPPORTED', isOperational: true });
  }
  // A partner that is its own plan's ROOT row: the seeder derives that plan's
  // future dates from the root's scheduled_date, so a carried one-off date
  // would shift the whole partner plan at the next top-up. Refused.
  const root = partners.find((partner) => partner.is_recurring === true && !partner.recurring_parent_id);
  if (root) {
    throw Object.assign(new Error('Cannot move this stop with the plan: a grouped service is the first visit of its own plan — move that stop from the schedule, or separate the services first'), { statusCode: 409, code: 'VISIT_SERIES_MOVE_UNSUPPORTED', memberId: root.id, isOperational: true });
  }
  const notMovable = partners.find((partner) => !vg.UNIT_MOVE_STATUSES.has(String(partner.status))
    && !(allowLive && vg.UNIT_MOVE_LIVE_STATUSES.has(String(partner.status))));
  if (notMovable) {
    throw Object.assign(new Error(`Cannot move this stop: a grouped service is ${notMovable.status} — separate it first`), { statusCode: 409, code: 'VISIT_MEMBER_NOT_MOVABLE', memberId: notMovable.id, isOperational: true });
  }
  // Full stop membership (the unit mover's rowStillAtVisitStop): each
  // partner on the visit's own customer / property / date tuple — never
  // another customer's row miswired into the visit — and on the
  // occurrence's date and property.
  const detached = !visit ? partners[0] : partners.find((partner) => dateOnly(partner.scheduled_date) !== dateOnly(occ.scheduled_date)
    || String(partner.property_id || '') !== String(occ.property_id || '')
    || !vg.rowStillAtVisitStop(partner, visit, [occ, ...partners.filter((other) => other !== partner)]));
  if (detached) {
    throw Object.assign(new Error('Cannot move this stop: a grouped service is no longer at this stop — separate it first'), { statusCode: 409, code: 'VISIT_MEMBER_DETACHED', memberId: detached.id, isOperational: true });
  }
}

// Nonblocking maintenance fences for the carried partners' own plans (their
// roots, sorted, the sweep's own plan excluded — it is already held).
async function tryLockPartnerPlans(trx, carryPartners, parentId) {
  const roots = [...new Set([...carryPartners.values()].flat().map(partnerSeriesRoot).filter(Boolean).map(String))]
    .filter((root) => root !== String(parentId))
    .sort();
  for (const root of roots) {
    const result = await trx.raw(
      'SELECT pg_try_advisory_xact_lock(hashtext(?), hashtext(?::text)) AS locked',
      ['recurring-series-maintenance', root],
    );
    if (result.rows[0]?.locked !== true) {
      throw Object.assign(new Error('A grouped service\'s plan is being updated — reload and try again.'), {
        statusCode: 409, isOperational: true, code: 'VISIT_CHANGED_RETRY',
      });
    }
  }
}

// Pending call-created follow-ups of the partners a series sweep will carry:
// each partner lands on its occurrence's projected day, so its follow-ups are
// planned against that day (pre-lock read, like the anchor's own plan).
async function planCarriedFollowUps(conn, carryPartners, siblings, projectedById) {
  const out = [];
  for (const sib of siblings) {
    const toDate = projectedById.get(String(sib.id));
    const partners = toDate && sib.visit_id ? (carryPartners.get(String(sib.visit_id)) || []) : [];
    for (const partner of partners) {
      const fromDate = dateOnly(partner.scheduled_date);
      const plan = await planCallFollowUpShift({ conn, parentServiceId: partner.id, fromDate, toDate });
      if (plan.length) out.push({ partnerId: String(partner.id), fromDate, toDate, plan });
    }
  }
  return out;
}

// Shift those follow-ups inside the sweep's transaction, only for a partner
// that actually landed on the day it was planned for, against the locked plan.
async function shiftCarriedFollowUps(conn, partnerPlans, carriedMembers, report, shiftLive) {
  const landed = new Map(carriedMembers.map((k) => [String(k.id), dateOnly(k.date)]));
  for (const p of partnerPlans) {
    if (landed.get(p.partnerId) !== p.toDate) continue;
    await shiftCallFollowUpsForParentMove({
      conn, parentServiceId: p.partnerId, fromDate: p.fromDate, toDate: p.toDate,
      occupancyHeld: true, suppressTechNotice: true, plan: p.plan, report, shiftLive,
    });
  }
}

// Dispatch-due rebase for a carried partner (mutates pUpdate). Returns true
// when the partner lands windowless awaiting placement: its slot display and
// route order clear, and the caller pre-closes its reminder.
function applyPartnerPlacementPatch(partner, pUpdate) {
  const awaitingPlacement = !pUpdate.window_start && !!partner.recurring_dispatch_due_date;
  Object.assign(pUpdate, recurringDispatchDuePatch(partner, pUpdate));
  if (awaitingPlacement) Object.assign(pUpdate, { time_window: null, window_display: null, route_order: null });
  return awaitingPlacement;
}

// A plan must never get two of its own visits on one day: the carried
// partner may not land where another live row of ITS plan already sits
// (rows moving in this sweep excluded).
async function assertPartnerPlanDayFree(trx, partner, dateStr, excludeIds) {
  const root = partnerSeriesRoot(partner);
  if (!root) return;
  const clash = await trx('scheduled_services')
    .whereRaw('(id = ? OR recurring_parent_id = ?)', [root, root])
    .whereNotIn('id', excludeIds)
    // NULL-safe: a legacy row with no status is live and holds its day.
    .whereRaw("COALESCE(status, '') NOT IN ('completed', 'cancelled')")
    .where('scheduled_date', dateStr)
    .first('id');
  if (clash) {
    throw Object.assign(new Error('That date lands on another visit in a grouped service\'s own plan — pick a different time'), {
      statusCode: 409,
      isOperational: true,
      code: 'SLOT_TAKEN',
      memberId: partner.id,
    });
  }
}

// CAS write of a carried partner, pinned to the row as the sweep read it
// (same tuple shape as a swept sibling's, plus visit_id). Returns the
// RETURNING rows; a lost race is a retryable 409. `pinLength`: the shift check
// read the stored length too (GATE_TECH_SHIFT_HOURS, a partner at the tapped stop).
async function writePartnerCas(trx, partner, pUpdate, pinLength = false) {
  const updated = await applyTrackLifecycleCas(
    trx('scheduled_services').where({
      id: partner.id,
      status: partner.status,
      scheduled_date: partner.scheduled_date,
      window_start: partner.window_start,
      window_end: partner.window_end ?? null,
      technician_id: partner.technician_id ?? null,
      visit_id: partner.visit_id,
      // the scope its reschedule_log row freezes (Codex #5669 r2)
      service_type: partner.service_type ?? null,
      service_id: partner.service_id ?? null,
      property_id: partner.property_id ?? null,
      ...((pinLength || (!pUpdate.window_end && process.env.REBOOKER_NULL_END_OCCUPANCY !== 'off'))
        ? { estimated_duration_minutes: partner.estimated_duration_minutes ?? null }
        : {}),
    }),
    partner,
  ).update(pUpdate, SERIES_MOVE_SNAPSHOT_COLUMNS);
  const rows = Array.isArray(updated) ? updated : null;
  if ((rows ? rows.length : updated) === 0) {
    throw Object.assign(new Error('Cannot reschedule — a grouped appointment changed concurrently'), {
      statusCode: 409,
      isOperational: true,
      code: 'SLOT_TAKEN',
      memberId: partner.id,
    });
  }
  return rows;
}

function recurrenceOrdinalOptions(baseDateStr, opts = {}) {
  const safe = baseDateStr ? String(baseDateStr).split('T')[0] : null;
  if (!safe) return opts;
  const base = parseETDateTime(safe + 'T12:00');
  if (isNaN(base.getTime())) return opts;
  const et = etParts(base);
  return {
    ...opts,
    nth: (opts.nth != null && opts.nth !== '' && !isNaN(parseInt(opts.nth)))
      ? parseInt(opts.nth)
      : Math.ceil(et.day / 7),
    weekday: (opts.weekday != null && opts.weekday !== '' && !isNaN(parseInt(opts.weekday)))
      ? parseInt(opts.weekday)
      : et.dayOfWeek,
  };
}

// ET-safe duplicate of nextRecurringDate (the original lives in
// server/routes/admin-schedule.js). Schedule dates are ET wall-clock
// strings — Railway runs TZ=UTC, so naive `new Date(s + 'T12:00:00')`
// math drifts at DST/midnight boundaries. Routed through datetime-et
// helpers here. Keep recurrence semantics in sync with the original.
function nextRecurringDate(baseDateStr, pattern, i, opts = {}) {
  const { nth, weekday, intervalDays } = opts;
  const safe = baseDateStr ? String(baseDateStr).split('T')[0] : null;
  if (!safe) return null;
  const base = parseETDateTime(safe + 'T12:00');
  if (isNaN(base.getTime())) return safe;
  const nthNum = (nth != null && nth !== '' && !isNaN(parseInt(nth))) ? parseInt(nth) : null;
  const wdayNum = (weekday != null && weekday !== '' && !isNaN(parseInt(weekday))) ? parseInt(weekday) : null;
  const intNum = (intervalDays != null && intervalDays !== '' && !isNaN(parseInt(intervalDays))) ? parseInt(intervalDays) : null;

  if (pattern === 'monthly_nth_weekday' && nthNum != null && wdayNum != null) {
    const baseEt = etParts(base);
    const totalMonths = (baseEt.month - 1) + i;
    const targetYear = baseEt.year + Math.floor(totalMonths / 12);
    const targetMonth1 = ((totalMonths % 12) + 12) % 12 + 1; // 1-12
    return etDateString(etNthWeekdayOfMonth(targetYear, targetMonth1, nthNum, wdayNum));
  }

  // Seasonal mosquito (9x Feb-Oct) is neither a month-interval nor a fixed
  // day-gap cadence — its gap is 1 month in season and 4 across the winter.
  // Delegate to the seeder so extension/reschedule here cannot drift from the
  // dates the series was seeded with (it would otherwise take the generic
  // 91-day fallback below and schedule winter visits).
  if (pattern === SEASONAL_FEB_OCT) return seasonalFebOctDate(safe, i, opts);
  // Lawn rounds: the same walk as the seeder (opts.roundAnchor is the series
  // anchor when `safe` is a later visit of it).
  if (pattern === LAWN_ROUNDS_9) return lawnRoundDateFrom(opts.roundAnchor, safe, i);
  if (MONTH_RECURRENCE_INTERVALS[pattern]) {
    return etDateString(addETMonthsByWeekday(base, MONTH_RECURRENCE_INTERVALS[pattern] * i, opts));
  }

  // every_6_weeks MUST be here (series-move incident 2026-08-30): the seeder's
  // copy has it, this one didn't, so a collective series move projected
  // siblings on the generic 91-day fallback (09-02 -> 12-02 instead of
  // 10-14). The parity test pins all three copies together.
  const intervals = { daily: 1, weekly: 7, biweekly: 14, every_6_weeks: 42 };
  let gap;
  if (pattern === 'custom' && intNum) gap = Math.max(1, intNum);
  else gap = intervals[pattern] || 91;
  return etDateString(addETDays(base, gap * i));
}

// Tell an open TrackPage (or customer portal) that a live job was
// rewound. The public tracker refetches on customer:job_update but only
// polls while en_route — an on_property viewer would otherwise sit on
// the stale "tech on site" screen until a manual refresh. Payload
// follows the strict customer-facing allowlist in job-status.js
// (job_id / status / eta / tech_id / tech_first_name / updated_at) —
// see the PII BOUNDARY block there before adding fields.
function emitCustomerJobRefresh(service, toStatus) {
  if (!service?.customer_id) return;
  // A rewound visit takes its Lock Screen card down (GATE_VISIT_LIVE_ACTIVITY; off = nothing).
  visitLiveActivity.poke(service.id);
  const io = getIo();
  if (!io) {
    logger.warn('[rebooker] io not initialized; skipping customer refresh broadcast');
    return;
  }
  io.to(`customer:${service.customer_id}`).emit('customer:job_update', {
    job_id: service.id,
    status: toStatus,
    eta: null,
    tech_id: service.technician_id || null,
    tech_first_name: null,
    updated_at: new Date(),
  });
}

// Occupancy-probe end for a row landing at `windowStart` with no stored
// end. window_end is nullable (schema-legal — admin edits leave open-ended
// windows), but the row still OCCUPIES a span once booked: the shared SQL
// predicate (scheduling/occupancy.js) COALESCEs a null end to
// window_start + NULLIF(estimated_duration_minutes, 0)-or-60. A write gate
// that skips (or probes a flat 60) for such a row is asymmetric with the
// read side — the booked row will block OTHERS across its derived span,
// while its own booking checked nothing (or less). Derive the same span
// here so write-side gates probe exactly what the row will occupy.
// deriveWindowEnd is the CANONICAL derivation (datetime-et) and its
// contract is inherited whole: null = the span would cross midnight, and
// "callers must treat null as a validation failure, never as a windowless
// visit" — so this THROWS the same pick-an-earlier-start rejection
// admin-schedule and the IB reschedule tool raise (codex #3377 P1: a
// 23:59 clamp silently under-probed the tail, and Postgres time
// arithmetic would wrap the booked row's effective end before its start).
// The pre-fix code was strictly worse on this edge either way: the series
// fallback built a '24:30' literal that blew up the ?::time cast inside
// the transaction.
// Kill switch: REBOOKER_NULL_END_OCCUPANCY=off restores the legacy
// behavior at every call site (single path skips its gate again, series
// fallbacks return to flat 60) — callers key on the env, not this helper.
function occupancyProbeEnd(windowStart, storedEnd, estimatedDurationMinutes) {
  if (storedEnd) return storedEnd;
  if (!windowStart) return null;
  const dur = Number(estimatedDurationMinutes) > 0 ? Number(estimatedDurationMinutes) : 60;
  const derived = deriveWindowEnd(windowStart, dur);
  if (!derived) {
    throw Object.assign(new Error('That window would cross midnight — pick an earlier start'), {
      statusCode: 400,
      isOperational: true,
      code: 'INVALID_WINDOW',
    });
  }
  return derived;
}

// Convert "08:00-09:00" → { start: '08:00', end: '09:00' }. Tolerates objects.
function parseWindow(w) {
  if (!w) return { start: null, end: null };
  if (typeof w === 'object') return { start: w.start || null, end: w.end || null };
  const m = String(w).match(/^(\d{1,2}:\d{2})-(\d{1,2}:\d{2})$/);
  if (!m) return { start: null, end: null };
  return { start: m[1], end: m[2] };
}

// Closed days for a series move's projection (owner 2026-10-22 "fix series
// edit", 2026-10-24 "FIX"), or null when the move
// keeps its projected dates. Read for:
//   - a STAFF move (initiatedBy 'admin'): staff moves skip the closed-day
//     refusal by design (reschedule(): the owner may book his own day off), so
//     a later visit the re-anchor lands on a closed day was picked by nobody
//     (10-22: a move to a fifth Thursday put the next visit on Thanksgiving);
//   - a customer web move that hands its later visits to dispatch (`deferred`
//     placement): only its anchor is checked against closed days, so a
//     hand-off took a closed day as its due date (10-23: a move to a Friday
//     put an untimed visit on Christmas). The page that names the next visit's
//     date reads them the same way (projectNextVisitDates).
// Other customer moves refuse a closed projected date (rescheduleSeries).
// One-off dates are read for SERIES_CLOSED_DAYS_HORIZON_DAYS; weekly days off
// and closed holidays hold on every date. The range rides along so
// assertClosedDaysUnchanged re-reads the same range under the move's locks.
// A failed read projects as before, like every series generator (fail-open).
async function loadSeriesClosedDays(conn, { initiatedBy = null, deferred = false } = {}) {
  if (initiatedBy !== 'admin' && !deferred) return null;
  const range = [etDateString(), etDateString(addETDays(new Date(), SERIES_CLOSED_DAYS_HORIZON_DAYS))];
  try {
    return { range, ...await require('./scheduling/blackout-dates').getBlackoutLayers(...range, conn) };
  } catch (err) {
    logger.warn(`[rebooker] closed days unreadable; series dates projected without them: ${err.message}`);
    return null;
  }
}

function blackoutWithTechWorkDays(closedDays, workDays) {
  if (!Array.isArray(workDays) || !workDays.length) return closedDays;
  const offWeekdays = new Set(closedDays?.weeklyDaysOff || []);
  for (let dow = 0; dow < 7; dow += 1) {
    if (!workDays.includes(dow)) offWeekdays.add(dow);
  }
  return {
    dates: closedDays?.dates || new Set(),
    weeklyDaysOff: offWeekdays,
    closedHolidays: closedDays?.closedHolidays || new Set(),
  };
}

async function loadSeriesTechWorkDays(conn, { initiatedBy = null, technicianIds = [] } = {}) {
  if (initiatedBy === 'admin' || !techWorkDaysLive()) return null;
  const ids = [...new Set(technicianIds.filter(Boolean).map(String))];
  if (!ids.length) return null;
  try {
    const rows = await conn('technicians').whereIn('id', ids).select('id', 'work_days');
    const map = new Map();
    for (const row of rows) {
      if (Array.isArray(row.work_days) && row.work_days.length) map.set(String(row.id), row.work_days);
    }
    return map.size ? map : null;
  } catch (err) {
    logger.warn(`[rebooker] tech work_days unreadable; series dates projected without them: ${err.message}`);
    return null;
  }
}

// The per-occurrence date projection a series shift writes — shared by
// rescheduleSeries (inside its transaction) and previewSeriesMove (read-only
// counts for the surfaces), so what a surface previews is exactly what the
// move probes and writes.
async function loadSeriesTechWorkDaysForParent(conn, { initiatedBy = null, service, parent, parentId } = {}) {
  if (initiatedBy === 'admin' || !techWorkDaysLive()) return null;
  const seriesTechIds = [service?.technician_id, parent?.technician_id].filter(Boolean);
  if (parentId) {
    const sibTechRows = await conn('scheduled_services')
      .where((q) => q.where('id', parentId).orWhere('recurring_parent_id', parentId))
      .whereNotIn('status', ['completed', 'cancelled'])
      .whereNotNull('technician_id')
      .distinct('technician_id');
    seriesTechIds.push(...sibTechRows.map((r) => r.technician_id));
  }
  return loadSeriesTechWorkDays(conn, { initiatedBy, technicianIds: seriesTechIds });
}

async function loadCandidateDayLoadAndArea(dateStr, service) {
  const scopeTech = techScopedConfirmActive() && service.technician_id ? service.technician_id : null;
  const { excludeHeld } = require('./visit-hold');
  let loadQuery = excludeHeld(
    db('scheduled_services')
      .where('scheduled_date', dateStr)
      .whereIn('status', ['pending', 'confirmed']),
    'scheduled_services',
  );
  if (scopeTech) loadQuery = loadQuery.where('technician_id', scopeTech);
  const dayLoad = await loadQuery.count('* as count').first();

  let nearbyQuery = excludeHeld(
    db('scheduled_services')
      .where('scheduled_date', dateStr)
      .whereIn('status', ['pending', 'confirmed']),
    'scheduled_services',
  );
  if (scopeTech) nearbyQuery = nearbyQuery.where('scheduled_services.technician_id', scopeTech);
  const nearbyServices = await nearbyQuery
    .leftJoin('customers', 'scheduled_services.customer_id', 'customers.id')
    .select('scheduled_services.service_address_zip', 'customers.zip', 'customers.city');

  const serviceZip = service.service_address_zip || service.zip;
  const sameAreaCount = nearbyServices.filter((s) => (
    (serviceZip && (s.service_address_zip || s.zip) === serviceZip)
    || (s.city || '').toLowerCase() === (service.city || '').toLowerCase()
  )).length;
  return { dayLoad, sameAreaCount };
}

async function makeSeriesProjector({ service, parent, newDate, seriesDateStr, conn = db, prefersNoWeekends, closedDays = null, techWorkDaysById = null }) {
  const pattern = parent.recurring_pattern;
  const isMonthBasedPattern = isMonthBasedRecurrence(pattern);
  // Seasonal series keep their seeded weekend/season contract on re-anchor
  // (codex r15 P2): conversion seeds seasonal series with skip_weekends,
  // but a weekend anchor (public availability can offer weekends) would
  // otherwise project every later occurrence onto weekends — and a shifted
  // date can cross the season edge (Oct 31 Sat → Nov 2). The customer's
  // picked anchor date itself is honored as-is; only projected siblings
  // shift. Scoped to seasonal so every other cadence keeps its
  // long-standing unshifted re-anchor behavior.
  // B6: the projected siblings honor the customer's LIVE weekday
  // preference alongside the operator-set series flag — the flag alone
  // is operator provenance; the preference is never persisted onto rows.
  // A caller projecting many dates for one series passes the preference it
  // already loaded (prefersNoWeekends) so each projection adds no query.
  const seriesSkipWeekends = !!parent.skip_weekends
    || (typeof prefersNoWeekends === 'boolean'
      ? prefersNoWeekends
      : await customerPrefersNoWeekends(conn, parent.customer_id));
  // `closedDays` (loadSeriesClosedDays): each projected later visit moves
  // forward off a closed day with the nudge the Edit appointment cadence
  // rewrite and the seeder share (scheduling/blackout-nudge.js); the anchor
  // stays as picked. Null = projected as before.
  // `roundSlot` (lawn rounds only): the cadence slot whose round the date must
  // stay in. Defaults to `raw`'s own round, which is right for a cadence date.
  const effectiveClosedFor = (techId) => (
    techWorkDaysById && techId ? blackoutWithTechWorkDays(closedDays, techWorkDaysById.get(String(techId))) : closedDays
  );
  const projectSeriesDate = (raw, roundSlot = null, techId = null) => {
    let out = String(raw).split('T')[0];
    // The weekend shift applies to EVERY recurring pattern (hook B6 P1 —
    // the old seasonal-only scoping predates the ruling): a weekend-
    // averse customer re-anchoring a quarterly/monthly series must not
    // get weekend siblings. The customer's picked anchor date itself is
    // honored as-is; only projected siblings shift.
    if (seriesSkipWeekends) {
      const at = parseETDateTime(`${out}T12:00`);
      const { dayOfWeek } = etParts(at);
      if (dayOfWeek === 0 || dayOfWeek === 6) {
        const back = parent.weekend_shift === 'back';
        const delta = back ? (dayOfWeek === 6 ? -1 : -2) : (dayOfWeek === 6 ? 2 : 1);
        out = etDateString(addETDays(at, delta));
      }
    }
    const dayClosed = effectiveClosedFor(techId);
    // Off a closed day or kept tech's weekly off-day (null = no-op).
    out = clearOfBlackout(out, dayClosed, { skipWeekends: seriesSkipWeekends }) || out;
    if (pattern === LAWN_ROUNDS_9) {
      const intendedDate = String(roundSlot || raw).split('T')[0];
      return clampDateToRound(pattern, out, { skipWeekends: seriesSkipWeekends, blackoutDates: dayClosed, intendedDate })
        || clampDateToRound(pattern, out, { intendedDate }) || out;
    }
    if (pattern !== SEASONAL_FEB_OCT) return out;
    return clampDateToSeason(SEASONAL_FEB_OCT, out, { skipWeekends: seriesSkipWeekends, blackoutDates: dayClosed }) || out;
  };
  const opts = {
    ...(isMonthBasedPattern
      ? recurrenceOrdinalOptions(newDate)
      : {
          nth: parent.recurring_nth,
          weekday: parent.recurring_weekday,
        }),
    intervalDays: parent.recurring_interval_days,
  };
  // Weekend shifts can COLLAPSE consecutive occurrences onto one weekday
  // (a daily series re-anchored Friday maps Sat+Sun+Mon all to Monday; a
  // 2-day cadence anchored Thursday maps Sat and Mon both to Monday) — a
  // plan must never write two of its own visits on one date (codex
  // #3509). Project each occurrence ONCE, memoized, advancing a collided
  // date day-by-day (still honoring the weekend rule, closed days and the
  // season clamp) — the collision probe and the write loop below read this same
  // mapping, so what gets probed is exactly what gets written.
  // Anchor delta (calendar days) — what a date EXCEPTION shifts by instead
  // of being regenerated from cadence (owner ruling 2026-08-28: "Nov 17
  // because the customer is traveling" survives "Sep 10 → Sep 15"). The
  // weekend/season rules still apply to the shifted date.
  const deltaDays = calendarDaysBetween(dateOnly(service.scheduled_date), seriesDateStr);
  const anchorDate = String(newDate).split('T')[0];
  // `step`: how many cadence steps after the anchor (see cadenceStep).
  const pureCadenceDate = (step, techId = null) => projectSeriesDate(
    nextRecurringDate(newDate, parent.recurring_pattern, step, opts),
    null,
    techId,
  );
  // Lawn rounds: a later visit keeps its distance in ROUNDS from the moved
  // visit (its series position against the anchor's), not its place in the
  // list. After a skipped or cancelled round the list is shorter than the
  // rounds it spans, and counting by list position would pull every later
  // visit a round early (the skipped round filled, each later visit on another
  // round's step). Every other pattern, and a caller that names no row,
  // counts by list position.
  const anchorRoundOrdinal = pattern === LAWN_ROUNDS_9 ? roundOrdinal(seriesPosition(service)) : null;
  const cadenceStep = (occurrenceIndex, sib) => {
    if (anchorRoundOrdinal == null || occurrenceIndex === 0 || !sib) return occurrenceIndex;
    const own = roundOrdinal(seriesPosition(sib));
    return own == null ? occurrenceIndex : Math.max(0, own - anchorRoundOrdinal);
  };
  // Every date this projection has handed out — cadence slots AND exception
  // landings — so no two rows are written on one day and no exception's
  // recorded position ties with a written date.
  const usedDates = new Set();
  // `roundSlot` (lawn rounds only): the cadence slot whose round the walk stays
  // in; defaults to `start`.
  const advancePastUsed = (start, roundSlot = start, techId = null) => {
    let out = start;
    const dayClosed = effectiveClosedFor(techId);
    for (let guard = 0; guard < 31 && usedDates.has(out); guard++) {
      let at = addETDays(parseETDateTime(`${out}T12:00`), 1);
      if (seriesSkipWeekends) {
        const { dayOfWeek } = etParts(at);
        if (dayOfWeek === 0 || dayOfWeek === 6) at = addETDays(at, dayOfWeek === 6 ? 2 : 1);
      }
      out = etDateString(at);
      out = clearOfBlackout(out, dayClosed, { skipWeekends: seriesSkipWeekends }) || out;
      if (pattern === LAWN_ROUNDS_9) {
        // Same at a round edge: walk back into the round the slot belongs to,
        // skipping the dates already handed out.
        out = clampDateToRound(pattern, out, {
          skipWeekends: seriesSkipWeekends,
          blackoutDates: { ...dayClosed, dates: new Set([...(dayClosed?.dates || []), ...usedDates]) },
          intendedDate: roundSlot,
        }) || out;
      }
      if (pattern === SEASONAL_FEB_OCT) {
        // At the season edge the clamp walks a November date back into
        // October, so it skips the dates already handed out as well: a walk
        // that kept landing on a used Oct 31 ran out its guard and wrote two
        // visits on one day (Codex #6500 r1 P2).
        out = clampDateToSeason(SEASONAL_FEB_OCT, out, {
          skipWeekends: seriesSkipWeekends,
          blackoutDates: { ...dayClosed, dates: new Set([...(dayClosed?.dates || []), ...usedDates]) },
        }) || out;
      }
    }
    usedDates.add(out);
    return out;
  };
  const cadenceSlotByOccurrence = new Map();
  let lastCadenceDate = null;
  const cadenceSlotDate = (occurrenceIndex, sib = null) => {
    if (cadenceSlotByOccurrence.has(occurrenceIndex)) return cadenceSlotByOccurrence.get(occurrenceIndex);
    const techId = occurrenceIndex === 0 ? null : (sib ? (sib.technician_id || null) : (service?.technician_id || null));
    let rawSlot = occurrenceIndex === 0 ? anchorDate : pureCadenceDate(cadenceStep(occurrenceIndex, sib), techId);
    // Mixed tech work_days across siblings (Codex P2): keep non-exception cadence
    // occurrences strictly increasing even when sibling k+1's tech works earlier than sibling k's tech.
    if (occurrenceIndex > 0 && lastCadenceDate && rawSlot <= lastCadenceDate) {
      const nextDay = etDateString(addETDays(parseETDateTime(`${lastCadenceDate}T12:00`), 1));
      rawSlot = projectSeriesDate(nextDay, rawSlot, techId);
    }
    const slot = advancePastUsed(rawSlot, undefined, techId);
    lastCadenceDate = slot;
    cadenceSlotByOccurrence.set(occurrenceIndex, slot);
    return slot;
  };
  const projectedByOccurrence = new Map();
  const projectOccurrenceDate = (occurrenceIndex, sib = null) => {
    if (projectedByOccurrence.has(occurrenceIndex)) return projectedByOccurrence.get(occurrenceIndex);
    const slot = cadenceSlotDate(occurrenceIndex, sib);
    let out = slot;
    if (occurrenceIndex > 0 && sib && sib.date_exception === true) {
      const techId = sib.technician_id || null;
      const shifted = projectSeriesDate(etDateString(addETDays(parseETDateTime(`${dateOnly(sib.scheduled_date)}T12:00`), deltaDays)), slot, techId);
      // Landing exactly on its own slot = the row rejoins the cadence.
      out = shifted === slot ? slot : advancePastUsed(shifted, slot, techId);
    }
    projectedByOccurrence.set(occurrenceIndex, out);
    return out;
  };
  // Under the caller's locks (rescheduleSeries): a day closed after the read
  // above would get a visit written onto it. Takes the closure fence SHARED,
  // as the capacity reader does after its own locks (the closure writers take
  // only that fence, exclusive, so the order cannot cycle — blackout-dates.js
  // lockClosureState), re-reads the same range and refuses the move when the
  // closed days changed (Codex #6500 r1 P2). No read, no check.
  const assertClosedDaysUnchanged = async (trx) => {
    if (!closedDays) return;
    const { lockClosureState, getBlackoutLayers } = require('./scheduling/blackout-dates');
    await lockClosureState(trx);
    const locked = await getBlackoutLayers(...closedDays.range, trx);
    const key = (layers) => ['dates', 'weeklyDaysOff', 'closedHolidays']
      .map((layer) => [...(layers[layer] || [])].sort().join(',')).join('|');
    if (key(locked) !== key(closedDays)) {
      throw Object.assign(new Error('Cannot reschedule — the closed days changed while saving; reload and try again'), {
        statusCode: 409,
        isOperational: true,
        code: 'SERIES_CHANGED',
      });
    }
  };
  return { pattern, isMonthBasedPattern, seriesSkipWeekends, opts, deltaDays, cadenceSlotDate, projectOccurrenceDate, assertClosedDaysUnchanged };
}

const PLAN_CADENCE_COLUMNS = ['recurring_pattern', 'recurring_interval_days', 'recurring_nth', 'recurring_weekday', 'skip_weekends', 'weekend_shift'];

// A plan's first visit as the mover reads it. A visit booked one-time and then adopted as a prepaid plan's first
// visit can carry neither plan mark (is_recurring, recurring_pattern); its child being moved then carries the plan's
// settings, on an in-memory copy (nothing is written). A marked first visit, or a moved visit that is not its marked
// child, returns the row unchanged, so the callers' "not part of a series" check still refuses it.
function planRootFor(root, moved) {
  if (!root || root.is_recurring || root.recurring_pattern) return root;
  const markedChild = moved.is_recurring === true && moved.recurring_pattern
    && String(moved.recurring_parent_id || '') === String(root.id);
  if (!markedChild) return root;
  return { ...root, is_recurring: true, ...Object.fromEntries(PLAN_CADENCE_COLUMNS.map((col) => [col, moved[col]])) };
}

// projectNextVisitDates: the plan rows from the moved visit on, and the first
// later row a series move would write. Null when the visit is not on a plan
// or nothing later can move.
async function loadNextVisitSweep(conn, serviceId) {
  const service = await conn('scheduled_services').where({ id: serviceId }).first();
  if (!service || service.is_recurring !== true) return null;
  const parentId = service.recurring_parent_id || service.id;
  const parent = planRootFor(await conn('scheduled_services').where({ id: parentId }).first(), service);
  if (!parent || (!parent.is_recurring && !parent.recurring_pattern)) return null;
  // A parent on another customer's account never drives this page's dates.
  if (String(parent.customer_id) !== String(service.customer_id)) return null;
  const siblings = await conn('scheduled_services')
    .whereRaw('(id = ? OR (recurring_parent_id = ? AND is_recurring = true))', [parentId, parentId])
    .where('customer_id', service.customer_id)
    .whereRaw('COALESCE(date_exception_cadence_date, scheduled_date) >= ?::date', [seriesPosition(service)])
    .whereNotIn('status', ['completed', 'cancelled'])
    .orderByRaw('COALESCE(date_exception_cadence_date, scheduled_date) asc, scheduled_date asc')
    .select('id', 'status', 'technician_id', 'customer_confirmed', 'scheduled_date', 'date_exception', 'date_exception_cadence_date', 'auto_dispatch_locked', 'auto_dispatch_excluded', 'visit_id', ...require('./visit-hold').heldColumn());
  const droppedIdx = siblings.findIndex((s) => String(s.id) === String(serviceId));
  if (droppedIdx === -1) return null;
  // GATE_VISIT_HOLD: a held sibling is counted, never the next visit the move shifts (the writer classifies it the same way).
  const swept = require('./visit-hold').markHeldSiblings(siblings.slice(droppedIdx), serviceId);
  const nextIdx = swept.findIndex((row, idx) => idx > 0 && RESCHEDULABLE_STATUSES.has(row.status));
  if (nextIdx === -1) return null;
  return { service, parent, swept, nextIdx, next: swept[nextIdx] };
}

// True when the customer's series move does NOT write the projected date on
// this later visit, so the page must name no date for it. Mirrors
// rescheduleSeries for a customer_self_serve move:
//  - a stop shared with another live service, or a frozen visit: deferred
//    placement keeps it in place; without deferred placement the move
//    refuses the whole series. Neither writes the date.
//  - deferred placement (GATE_CUSTOMER_RECURRING_DISPATCH) also keeps a row
//    that is not pending/confirmed, is customer-confirmed, is dispatch-locked
//    or excluded, or has a sendable reminder. An unreadable state counts as
//    kept, as it does in the move.
//  - without deferred placement every other movable row takes its date.
async function nextVisitIsKept(conn, next, { deferred, now = new Date() }) {
  // `strict` (a caller's transaction): an unreadable state throws so the
  // savepoint below rolls back. A read that failed inside a transaction
  // leaves it aborted in Postgres even when the error is caught, and the
  // mover's writes after the Confirm pin would then fail.
  const read = async (c, strict) => {
    if (next.visit_id && await visitStopIsHeld(c, next.visit_id, { strict })) return true;
    if (!deferred) return false;
    if (!['pending', 'confirmed'].includes(next.status)) return true;
    if (next.customer_confirmed || next.auto_dispatch_locked || next.auto_dispatch_excluded) return true;
    const freeze = await require('./auto-dispatch/route-tiers').loadReminderFreeze(c, [next.id], now);
    if (!freeze || freeze.failed) {
      if (strict) throw new Error('Next visit reminder state unreadable');
      return true;
    }
    return freeze.frozen.has(next.id);
  };
  try {
    return conn.isTransaction && typeof conn.transaction === 'function'
      ? await conn.transaction((sp) => read(sp, true))
      : await read(conn, false);
  } catch {
    return true;
  }
}

async function visitStopIsHeld(conn, visitId, { strict = false } = {}) {
  const live = await conn('scheduled_services').where({ visit_id: visitId })
    .whereNotIn('status', ['completed', 'cancelled', 'skipped', 'no_show'])
    .count({ n: 'id' }).first();
  if (Number(live?.n || 0) >= 2) return true;
  const verdict = await require('./visit-groups').frozenVisitVerdict(conn, visitId);
  if (strict && verdict?.reason === 'unreadable') throw new Error('Next visit stop unreadable');
  return !!verdict?.frozen;
}

// GATE_VISIT_HOLD write fence shared by single and series CAS updates:
// non-releasing writes require `held_at IS NULL`; a person's hold-releasing
// write pins the observed `held_at` so two concurrent submissions cannot both
// release the same hold and duplicate reschedule logs/notices.
function holdCasPredicate(releasesHold, row) {
  if (!require('./visit-hold').visitHoldLive()) return {};
  return { held_at: releasesHold ? row.held_at : null };
}

async function loadKeptTechUnavailability(service, reason, today) {
  if (!reason || !service.technician_id) return { workDays: null, absentDays: null, failed: false };
  const { absentTechDays } = require('./technician-eligibility');
  const workDays = techWorkDaysLive()
    ? await db('technicians').where({ id: service.technician_id }).first('id', 'work_days').catch(() => null)
    : null;
  try {
    const absentDays = await absentTechDays(db, {
      dateFrom: etDateString(addETDays(today, 1)),
      dateTo: etDateString(addETDays(today, 10)),
      technicianIds: [service.technician_id],
    });
    return { workDays, absentDays, failed: false };
  } catch (err) {
    // Partial unit-test DB mocks (lacking .whereBetween/.whereNotNull) throw TypeError;
    // real DB errors fail closed so customer reschedule options are withheld.
    if (err instanceof TypeError) return { workDays, absentDays: null, failed: false };
    logger.warn(`[rebooker] failed to read technician absences for ${service.technician_id}: ${err.message}`);
    return { workDays, absentDays: null, failed: true };
  }
}

function isKeptTechUnavailableOnDate(unavail, technicianId, dateStr, isOffDay) {
  if (unavail.workDays && isOffDay(unavail.workDays, dateStr)) return true;
  return Boolean(unavail.absentDays && unavail.absentDays.has(`${technicianId}:${dateStr}`));
}

class SmartRebooker {
  async findRescheduleOptions(serviceId, reason, opts = {}) {
    const service = await db('scheduled_services')
      .where('scheduled_services.id', serviceId)
      .leftJoin('customers', 'scheduled_services.customer_id', 'customers.id')
      .select('scheduled_services.*', 'customers.first_name', 'customers.last_name',
        'customers.city', 'customers.zip', 'customers.waveguard_tier',
        // Divergence-guarded pin (overrides the raw lat/lng of the `*`) for
        // the travel-gap probe below.
        ...guardedCoordSelects(db))
      .first();

    if (!service) throw new Error('Service not found');

    const options = [];
    const today = new Date();

    // Rain-out SMS alternates enumerate their own dates (not via find-time)
    // — skip owner blackout days here too (shared helper, fail-open).
    const { getBlackoutDates } = require('./scheduling/blackout-dates');
    const blackout = await getBlackoutDates(
      etDateString(addETDays(today, 1)),
      etDateString(addETDays(today, 10)),
    );

    // Work days + absences (GATE_TECH_WORK_DAYS + technician_absences):
    // non-admin flows keep the visit's technician, so never offer an absent or
    // off day that commit would reject with 409 SLOT_TAKEN (P1-14). Withhold
    // customer options if absence lookup fails so unverified days are never offered.
    const { isOffDay } = require('./technician-eligibility');
    const techUnavailability = await loadKeptTechUnavailability(service, reason, today);
    if (techUnavailability.failed) return [];

    // Shift hours (GATE_TECH_SHIFT_HOURS). A non-admin commit of one of these
    // options refuses a window the kept technician's shift does not hold
    // (rescheduleOnce, shiftLive), so that flow is not offered one: clashesAt
    // below answers true for it. The block is the commit's (rowBlockMinutes:
    // the offered start, and the later of the offered end and the start plus
    // the stored length). The office's own commit is not checked, so a caller
    // that commits as the office (opts.initiatedBy 'admin': the dispatch
    // board's rain-out sheet) and the admin picker (no reason) keep every
    // window. Those two, gate off, or no technician: no read.
    // A grouped stop commits as one unit, and the unit mover judges every
    // member's landing on that member's technician: the same test here
    // (visit-groups unitShiftTest; null for an ungrouped visit).
    const shiftJudgedList = !!reason && opts.initiatedBy !== 'admin';
    const unitRefuses = shiftJudgedList ? await require('./visit-groups').unitShiftTest(db, service) : null;
    const keptShiftOf = shiftJudgedList && !unitRefuses && service.technician_id
      ? await require('./technician-eligibility').loadTechShifts(db, { technicianIds: [service.technician_id] })
      : null;
    const outsideKeptShift = (dateStr, windowStart, windowEnd) => {
      if (unitRefuses) return unitRefuses(dateStr, windowStart, windowEnd);
      if (!keptShiftOf) return false;
      const { startMin, endMin } = require('./scheduling/window-rules').rowBlockMinutes({
        window_start: windowStart, window_end: windowEnd, estimated_duration_minutes: service.estimated_duration_minutes });
      if (startMin == null) return false;
      const held = require('./technician-eligibility').shiftBounds(keptShiftOf(service.technician_id, dateStr), startMin, endMin);
      return held.openMin > startMin || held.closeMin < endMin;
    };

    // The span the occupancy probe tests (and a route-checked search uses):
    // date-independent, so computed once.
    const effDuration = (() => {
      // Callers that book a DIFFERENT span than the visit's own block
      // (rain-out commits a one-hour slot) pass probeSpanMinutes so the
      // probe tests exactly what they will submit.
      const forced = parseInt(opts.probeSpanMinutes, 10);
      if (Number.isInteger(forced) && forced > 0) return forced;
      // Stored span FIRST, then the duration estimate — the same order
      // the RescheduleModal uses to build the window it submits, so the
      // probe tests exactly the block Select will commit.
      if (service.window_start && service.window_end) {
        const [h1, m1] = String(service.window_start).split(':').map(Number);
        const [h2, m2] = String(service.window_end).split(':').map(Number);
        const span = (h2 * 60 + (m2 || 0)) - (h1 * 60 + (m1 || 0));
        if (span > 0) return span;
      }
      const d = parseInt(service.estimated_duration_minutes, 10);
      if (Number.isInteger(d) && d > 0) return d;
      return 60;
    })();

    // True when the commit's own overlap probe finds a clash for this window,
    // or the kept technician's shift does not hold it (outsideKeptShift).
    // A probe failure keeps the candidate (legacy behavior) — the commit-time
    // check still rejects a genuine clash.
    const clashesAt = async (dateStr, windowStart, windowEnd) => {
      if (outsideKeptShift(dateStr, windowStart, windowEnd)) return true;
      try {
        const clash = await findConflictingVisits({
          db,
          date: dateStr,
          windowStart,
          windowEnd,
          excludeServiceIds: [String(serviceId)],
          excludeStatuses: [...NOT_A_ROUTE_STOP_STATUSES, 'completed'],
          // Travel gap: a CUSTOMER-FACING day option (rain-out sheet) must
          // survive the commit's own probe. Admin reschedule-options stay
          // overlap-only — staff saves are advisory (GH codex #3803 r3 P2).
          ...(opts.travelGap === true ? { travel: { lat: service.lat ?? null, lng: service.lng ?? null } } : {}),
          // Second technician (gate-scoped inside the probe): every committer
          // of these days (rain-out, the admin picker) keeps the visit's own
          // technician, and commit probes that technician's route — so the
          // option is judged on the same route and offer == commit.
          technicianId: service.technician_id || null,
        });
        return clash.length > 0;
      } catch (err) {
        logger.warn(`[rebooker] suggestion occupancy probe failed for ${dateStr}: ${err.message}`);
        return false;
      }
    };

    const buildOption = (candidate, window, extra = {}) => ({
      date: candidate.dateStr,
      dayOfWeek: candidate.candidateDate.toLocaleDateString('en-US', { weekday: 'long', timeZone: 'America/New_York' }),
      displayDate: candidate.candidateDate.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'America/New_York' }),
      currentLoad: candidate.load,
      sameAreaServices: candidate.sameAreaCount,
      suggestedWindow: window,
      score: candidate.score,
      ...extra,
    });

    // Skip candidates whose committed block would deterministically 409:
    // the picker submits window.start + the visit's own duration, so test
    // exactly that span with the same occupancy predicate
    // reschedule() enforces. Without this, busy days surface suggestions
    // that can never be selected.
    const admit = async (candidate) => {
      const [h, m] = String(candidate.window.start).split(':').map(Number);
      const endTotal = Math.min(h * 60 + (m || 0) + effDuration, 23 * 60 + 59);
      const candidateEnd = `${String(Math.floor(endTotal / 60)).padStart(2, '0')}:${String(endTotal % 60).padStart(2, '0')}`;
      if (await clashesAt(candidate.dateStr, candidate.window.start, candidateEnd)) return;
      options.push(buildOption(candidate, candidate.window));
    };

    // Route-checked day list (owner 2026-10-29): the eligible days are
    // collected and ranked by the dispatcher's route check instead of being
    // probed one by one. Arrival-window routing off, or the check cannot run:
    // the loop below probes them one by one.
    const routeRanked = require('./scheduling/route-ranked-days').routeRankedDaysLive();
    const eligible = [];

    for (let d = 1; d <= 10; d++) {
      // ET calendar math — toISOString() reads the UTC date while displayDate
      // below formats in ET, so between 8 PM and midnight ET the customer would
      // see "Thu Jun 11" but the system would book Jun 12. Derive both from ET.
      const candidateDate = addETDays(today, d); // anchored at noon UTC on the ET calendar day

      const dateStr = etDateString(candidateDate);
      if (blackout.has(dateStr)) continue;
      if (isKeptTechUnavailableOnDate(techUnavailability, service.technician_id, dateStr, isOffDay)) continue;
      // A seasonal (Feb–Oct) visit must not be OFFERED a Nov–Jan option to
      // flows that commit with a non-admin initiator: rain-out calls
      // reschedule() as 'tech', whose season guard would reject the target —
      // recording failures and leaving the job unmoved (codex r14 P1).
      // Late-October rain-outs simply offer the remaining in-season days.
      // The ADMIN dispatch picker calls this generator with NO reason and
      // commits as 'admin', which deliberately allows off-season exceptions —
      // its options stay unfiltered (codex r15 P2).
      if (reason && service.recurring_pattern === SEASONAL_FEB_OCT) {
        const month = Number(dateStr.slice(5, 7));
        if (month < 2 || month > 10) continue;
      }
      // Same for a lawn round: reschedule() refuses a non-admin move out of
      // the visit's round, so do not offer one.
      if (reason && leavesOwnRound(service.recurring_pattern, service.scheduled_date, dateStr)) continue;

      const { dayLoad, sameAreaCount } = await loadCandidateDayLoadAndArea(dateStr, service);

      let score = 100;
      const load = parseInt(dayLoad.count);
      if (load > 8) score -= 30;
      else if (load > 6) score -= 15;
      else if (load > 4) score -= 5;

      score += sameAreaCount * 10; // Route density bonus
      score += Math.max(0, (8 - d)) * 5; // Sooner is better
      if (candidateDate.getDay() === new Date(service.scheduled_date).getDay()) score += 8; // Same day of week

      const window = this.findBestWindow(service);
      const candidate = { dateStr, candidateDate, load, sameAreaCount, score, window };

      if (routeRanked) { eligible.push(candidate); continue; }
      await admit(candidate);
    }

    if (routeRanked) {
      const ranked = await require('./scheduling/route-ranked-days').rankRouteCheckedDays({
        serviceId, service, candidates: eligible, durationMinutes: effDuration,
        caller: opts.caller || null, clashesAt,
      });
      if (ranked) {
        return ranked.slice(0, 3).map((entry) => buildOption(entry.candidate, entry.window, entry.routeChecked
          ? { routeChecked: true, ...(Number.isFinite(Number(entry.slot?.detour_minutes))
            ? { driveMinutes: Math.round(Number(entry.slot.detour_minutes)) } : {}),
          ...(entry.alreadyLate === true ? { dayAlreadyLate: true } : {}) }
          : { routeChecked: false }));
      }
      // No day could be route-checked: today's list, from the same candidates.
      for (const candidate of eligible) await admit(candidate);
    }

    options.sort((a, b) => b.score - a.score);
    // GATE_AUTO_DISPATCH_DAY_RULES: a Sunday follows every Monday-Saturday option, as on the route-checked list.
    return require('./scheduling/route-ranked-days').sundaysLast(options, (option) => option.date).slice(0, 3);
  }

  findBestWindow(service) {
    const s = (service.service_type || '').toLowerCase();
    if (s.includes('lawn') || s.includes('turf') || s.includes('mosquito')) return { start: '08:00', end: '10:00', display: '8:00-10:00 AM' };
    return { start: '09:00', end: '12:00', display: '9:00 AM-12:00 PM' };
  }

  // Read-only counterpart to the exact commit probe; ordinary movers omit it.
  async previewMoveConflicts(serviceId, newDate, newWindow, options = {}) {
    const conn = options.conn || db;
    const service = await conn('scheduled_services').where({ id: serviceId }).first();
    if (!service) throw Object.assign(new Error('Service not found'), { statusCode: 404 });
    const date = dateOnly(newDate);
    const win = parseWindow(newWindow);
    const persistedEnd = win.end || (options.clearWindowEnd === true ? null : service.window_end);
    const windowStart = win.start || service.window_start;
    const windowEnd = persistedEnd || (process.env.REBOOKER_NULL_END_OCCUPANCY === 'off'
      ? null : occupancyProbeEnd(windowStart, null, service.estimated_duration_minutes));
    if (!date || !windowStart || !windowEnd) return [];
    if (options.overlapAdvisory === true && options.adminWindowRules === true
      && arrivalWindowRoutingEnabled()) await preloadServiceLocations(conn, [serviceId]);
    const technicianId = Object.prototype.hasOwnProperty.call(options, 'technicianId')
      ? options.technicianId : service.technician_id;
    const target = {
      id: serviceId,
      date,
      windowStart,
      windowEnd,
      technicianId,
      changes: {
        scheduled_date: date,
        window_start: windowStart,
        window_end: persistedEnd,
        technician_id: technicianId || null,
      },
    };
    const travel = options.travelGap === true ? await resolveStopCoords(conn, serviceId) : undefined;
    const { snapshot } = await probeMoveConflicts({
      conn,
      target,
      excludeServiceIds: [...new Set([serviceId, ...(options.excludeServiceIds || [])].map(String))],
      options,
      travel,
    });
    return snapshot;
  }

  async reschedule(serviceId, newDate, newWindow, reason, initiatedBy, options = {}) {
    // GATE_VISIT_HOLD backstop: a held visit moves only for a person who chose to (options.releaseHold). That move ends
    // the hold in its own UPDATE (rescheduleOnce); every other write fences `held_at IS NULL`. Nothing is released here.
    const releasing = await require('./visit-hold').guardHeldMove(serviceId, { releaseHold: options.releaseHold === true });
    try {
      const moved = await this.rescheduleOnce(serviceId, newDate, newWindow, reason, initiatedBy, options);
      if (releasing) await require('./visit-hold').closeHoldBell(serviceId, 'released');
      return moved;
    } catch (err) {
      // The single-row CAS found the row grouped AFTER the pre-read (codex
      // #3609 r13 P2): re-enter once so the fresh read routes through the
      // unit mover (whole-visit move) instead of moving the lone member.
      if (err && err.code === 'VISIT_MEMBERSHIP_CHANGED' && !options._membershipRetried && !options.trx) {
        return this.reschedule(serviceId, newDate, newWindow, reason, initiatedBy, { ...options, _membershipRetried: true });
      }
      throw err;
    }
  }

  async rescheduleOnce(serviceId, newDate, newWindow, reason, initiatedBy, options = {}) {
    const readConn = options.trx || db;
    const service = await readConn('scheduled_services').where({ id: serviceId }).first();
    if (!service) throw new Error('Service not found');
    const allowedStatuses = options.allowLive === true
      ? new Set([...RESCHEDULABLE_STATUSES, ...LIVE_OVERRIDE_STATUSES])
      : RESCHEDULABLE_STATUSES;
    if (!allowedStatuses.has(service.status)) {
      throw Object.assign(new Error(`Cannot reschedule a ${service.status} job`), {
        statusCode: 409,
      });
    }
    // Collective choke point (see collectiveMoveGateOn): a DATE move of a
    // cadence visit is a series move. Same-date window edits, boosters
    // (is_recurring=false) and one-time visits stay single. The caller's
    // `expect` pin (date/window) carries over as the series writer's own
    // expectAnchor fence; excludeServiceIds is a batch-mover concept the
    // series path has no use for.
    //
    // Visit group (visit-group-scope.md §2, R3 ruled rev 5): a grouped row
    // moves its WHOLE visit — every live member, each through this same
    // choke point with visitPolicy:'single'. "Just this service" is the
    // explicit split action, never a flag here. Gate-independent: existing
    // visits keep their lifecycle even if the creation gate is later unset.
    // A grouped pre-read whose visit the mover declined (fewer than two
    // live members, or not open) falls through to the single-row path —
    // but the stop lock was released with the plan, so a sibling can join
    // that same visit before this move commits (codex #3609 r14 P2). The
    // move transaction re-takes the stop lock and re-counts the members
    // (soloVisitRecheck below); a visit that gained a member re-enters
    // through the unit mover.
    let soloVisitRecheck = false;
    if (options.expectScope && (options.expectScope === 'series') !== movesAsSeries(service, newDate)) throw scopeChangedError();
    if (options.visitPolicy !== 'single' && service.visit_id
      && options.seriesPolicy !== 'single' && movesAsSeries(service, newDate)) {
      // A retry of a series carry that already COMMITTED (the stop keeps its
      // visit) replays before the unit mover's eligibility checks — a visit
      // that froze since must not turn a committed move into a refusal and
      // skip its replay cleanup (same rule as rescheduleSeries' entry).
      const committed = await findPriorSeriesMove(db, serviceId, seriesOperationKey(serviceId, newDate, newWindow, options), service, newDate, options.expect || null);
      if (committed) {
        await replaySeriesMoveCleanup(committed);
        return replaySeriesMoveWithQuality(committed, newDate, serviceId, options);
      }
    }
    if (options.visitPolicy !== 'single' && service.visit_id) {
      const unit = await require('./visit-groups').moveVisitAsUnit({
        rebooker: this, serviceId, service, newDate, newWindow, reason, initiatedBy,
        // Carry gate (staff only): the unit mover declines the implicit
        // widening it would refuse, and the choke point below re-enters the
        // series writer, which carries the visit's partners itself.
        options: seriesCarriesVisitFor(initiatedBy, options) ? { ...options, seriesCarriesVisit: true } : options,
      });
      if (unit) return unit;
      // The caller's DISCLOSURE decision assumed a grouped visit (dispatch
      // sets seriesPolicy 'single' + expectGroupedVisit on that basis; local
      // gate r44): if the locked plan found the visit solo — a sibling went
      // terminal since the caller's count — proceeding single-row would move
      // a recurring occurrence without the acknowledgement an ungrouped
      // anchor requires. Surface CHANGED; the client refreshes and
      // re-submits against the now-ungrouped anchor.
      if (options.expectGroupedVisit === true) {
        throw Object.assign(new Error('Cannot reschedule — the visit changed concurrently'), { statusCode: 409, code: 'VISIT_MEMBERSHIP_CHANGED' });
      }
      soloVisitRecheck = true;
    }
    // Membership fence (codex #3609 r13 P2): the row read above was
    // ungrouped, so this request takes the single-row path — but
    // a grouping write (retired 2026-10-22) could group it between that read
    // and the move transaction, and normal callers do not carry membership
    // in `expect`.
    // Pin visit_id IS NULL in the CAS below; a miss that finds the row
    // grouped surfaces VISIT_MEMBERSHIP_CHANGED and reschedule() re-enters
    // through the unit mover. A caller that fenced membership itself, or
    // an explicit single-row member move, keeps its own contract.
    const membershipFenced = options.visitPolicy !== 'single' && !service.visit_id
      && !Object.prototype.hasOwnProperty.call(options.expect || {}, 'visit_id');
    // GATE_VISIT_HOLD: a person's move of a held visit ends the hold in this same UPDATE; any other move fences held_at IS NULL.
    const visitHold = require('./visit-hold');
    const releasesHold = visitHold.rowIsHeld(service) && options.releaseHold === true;
    // Size rule (owner 2026-10-31, lawn_rounds_9 only): a one-off date move falls through to the
    // single path below, which keeps the OUT_OF_ROUND guard (see movesAsSeries).
    if (options.seriesPolicy !== 'single' && movesAsSeries(service, newDate)) {
      // A retry of a series move that already committed finds the anchor ON
      // the target (no date delta) — resolve the prior move by request
      // identity BEFORE branching on the anchor's mutable date, so the
      // retry replays it (and its caller can finish the effects) instead of
      // falling into a same-date single edit.
      const opKey = seriesOperationKey(serviceId, newDate, newWindow, options);
      // A held visit picked back onto its prior date (without an explicit
      // idempotency key from a retried staff series move) must still run
      // through the mover to release the hold rather than replaying a
      // pre-hold move; explicit operationKey retries keep their replay fence.
      const prior = (releasesHold && !options.operationKey)
        ? null
        : await findPriorSeriesMove(db, serviceId, opKey, service, newDate, options.expect || null);
      if (prior) {
        await replaySeriesMoveCleanup(prior);
        return replaySeriesMoveWithQuality(prior, newDate, serviceId, options);
      }
      if (dateOnly(newDate) !== dateOnly(service.scheduled_date)) {
        const { seriesPolicy: _policy, expect, excludeServiceIds: _exclude, ...seriesOptions } = options;
        // The caller's full scheduling pin rides along: a start-only or
        // date-only resolution derived its window from window_end /
        // estimated_duration_minutes, so those must fence the series anchor
        // too, not just date + start.
        if (expect && !seriesOptions.expectAnchor) {
          const pin = {};
          for (const col of ['scheduled_date', 'window_start', 'window_end', 'estimated_duration_minutes']) {
            if (Object.prototype.hasOwnProperty.call(expect, col)) pin[col] = expect[col];
          }
          if (Object.keys(pin).length) seriesOptions.expectAnchor = pin;
        }
        // A caller-minted key rides along in seriesOptions; a DERIVED key is
        // never handed over as one — rescheduleSeries derives the identical
        // key itself and keeps its retry-horizon / supersession semantics.
        return this.rescheduleSeries(serviceId, newDate, newWindow, reason, initiatedBy, seriesOptions);
      }
    }
    const wasLive = LIVE_OVERRIDE_STATUSES.has(service.status);
    // Evidence-based rewind test — broader than wasLive (live track_state
    // or stale stamps under a non-live status). Drives the lifecycle reset
    // AND the post-commit tracker cleanup below; movability stays
    // status-based. For NON-live rows the rewind is additionally gated on
    // the DATE actually changing: a same-date window edit of a visit with
    // genuine same-day tracker state must not erase the active attempt.
    const sameDayTarget = dateOnly(newDate) === dateOnly(service.scheduled_date);
    const lifecycleRewound = wasLive || (!sameDayTarget && needsLifecycleRewind(service));

    // A past target date moves the job where no "upcoming" query will ever
    // find it — silently never serviced. Stale SMS replies and freeform
    // admin input both reach this path.
    const newDateStr = String(newDate || '').split('T')[0];
    if (!/^\d{4}-\d{2}-\d{2}$/.test(newDateStr) || newDateStr < etDateString()) {
      throw Object.assign(new Error('Reschedule target date is invalid or in the past'), {
        statusCode: 400,
        isOperational: true,
        code: 'INVALID_DATE',
      });
    }

    // Owner blackout re-check at COMMIT for every non-admin initiator
    // (customer self-serve, SMS replies, rain-out/auto flows): the option
    // being confirmed may have been generated before the owner blocked the
    // date. Admin-initiated moves stay unblocked BY DESIGN — the owner can
    // knowingly book his own day off from dispatch. Fail-open helper, except
    // for the nightly auto-dispatch move: it blocks when the list is unreadable.
    if (initiatedBy !== 'admin') {
      const { isBlackoutDate } = require('./scheduling/blackout-dates');
      if (await isBlackoutDate(newDateStr, options.trx, { strict: isNightWriter(initiatedBy) })) {
        throw Object.assign(new Error('That day is no longer available'), {
          statusCode: 409,
          isOperational: true,
          code: 'SLOT_TAKEN',
        });
      }
    }
    // A single occurrence of a seasonal (Feb–Oct) series must not move into
    // the Nov–Jan gap either (codex r10 P1 — small moves skip the series
    // re-anchor and its guard entirely): an October visit postponed into
    // November is a prohibited winter treatment. Both parents and seeded
    // children carry recurring_pattern, so the row's own column decides.
    // Admin moves stay allowed — an off-season visit is an office decision.
    if (initiatedBy !== 'admin' && service.recurring_pattern === SEASONAL_FEB_OCT) {
      const month = Number(newDateStr.slice(5, 7));
      if (month < 2 || month > 10) {
        throw Object.assign(new Error('This seasonal program runs February through October — winter dates are not available for this visit. Contact the office if you need an exception.'), {
          statusCode: 409,
          isOperational: true,
          code: 'OFF_SEASON',
        });
      }
    }

    // A lawn round visit stays inside its round (one visit a round, nine a
    // year). Admin moves stay allowed, like the seasonal guard above.
    if (initiatedBy !== 'admin' && leavesOwnRound(service.recurring_pattern, service.scheduled_date, newDateStr)) {
      throw Object.assign(new Error(OUT_OF_ROUND_MESSAGE), {
        statusCode: 409,
        isOperational: true,
        code: 'OUT_OF_ROUND',
      });
    }

    const originalDate = service.scheduled_date;
    const win = parseWindow(newWindow);
    // clearWindowEnd (office Combine compensation, pre-push codex #3843
    // P1): an open-ended row that was moved onto a materialized end must
    // be put back open-ended — `end: null` alone keeps the current end.
    const windowEnd = win.end || (options.clearWindowEnd === true ? null : service.window_end);

    // Same-day target whose window already elapsed in ET is just as
    // unreachable as yesterday — a stale morning option accepted in the
    // afternoon would move the job into a past window. Shared cutoff logic
    // (datetime-et.sameDayWindowElapsed) so every mover rejects identically.
    if (sameDayWindowElapsed(newDateStr, windowEnd || win.start || service.window_start)) {
      throw Object.assign(new Error('That window has already passed today'), {
        statusCode: 409,
        isOperational: true,
        code: 'SLOT_TAKEN',
      });
    }
    // Gate span ≠ persisted span: window_end stays null when the caller
    // left it open-ended, but the occupancy checks below probe the span
    // the row will actually occupy per the read predicate. Previously a
    // null windowEnd skipped all three guarded blocks entirely — a
    // start-but-no-end row could be moved onto an occupied slot with NO
    // check, a latent double-booking reachable from every reschedule
    // caller (customer links, dispatch board, rain-out on legacy rows).
    const occupancyGateEnd = windowEnd || (
      process.env.REBOOKER_NULL_END_OCCUPANCY === 'off'
        ? null
        : occupancyProbeEnd(win.start || service.window_start, null, service.estimated_duration_minutes)
    );
    // keepStatus (office Combine, GH codex #3843 r1 P1): the abut move is
    // incidental to grouping, so the row keeps its own status — the unit
    // mover's sibling rule — instead of landing on 'confirmed'; a failed
    // Combine then has nothing to un-confirm. A live row still rewinds.
    const landedStatus = options.pendingConfirmation === true ? 'pending'
      : (options.keepStatus === true && !lifecycleRewound ? service.status : 'confirmed');
    const holdCasWhere = holdCasPredicate(releasesHold, service);
    const updates = {
      scheduled_date: newDate,
      window_start: win.start || service.window_start,
      window_end: windowEnd,
      status: landedStatus,
      ...(releasesHold ? { held_at: null, hold_released_at: new Date() } : {}),
      ...(options.pendingConfirmation === true ? { customer_confirmed: false, confirmed_at: null } : {}),
      ...(!isNightWriter(initiatedBy) ? recurringDispatchDuePatch(service, {
        scheduled_date: newDate, window_start: win.start || service.window_start,
      }) : {}),
      ...(lifecycleRewound ? LIVE_LIFECYCLE_RESET : {}),
      // A this-visit-only DATE move of a cadence visit is a deliberate
      // exception to the series — see dateExceptionStamp.
      ...(!sameDayTarget ? dateExceptionStamp(service, initiatedBy) : {}),
      ...customerPickEnd(service, initiatedBy, win.start || service.window_start),
    };
    if (Object.prototype.hasOwnProperty.call(options, 'technicianId')) {
      updates.technician_id = options.technicianId;
    }
    // A day or tech change invalidates the stop's route sequence: clear it so
    // the destination day appends the stop (every consumer sorts
    // COALESCE(route_order, 999)) instead of interleaving the old day's
    // number. Canonical clear for every rebooker caller — auto-dispatch tier
    // day-moves ride this path. Same-day window-only reschedules keep their
    // sequence.
    let routeOrderInvalidated = false;
    {
      const svcDay = dateOnly(service.scheduled_date);
      const techChanges = Object.prototype.hasOwnProperty.call(options, 'technicianId')
        && (options.technicianId || null) !== (service.technician_id || null);
      routeOrderInvalidated = dateOnly(newDate) !== svcDay || techChanges || releasesHold;
      if (routeOrderInvalidated) {
        updates.route_order = null;
      }
    }
    // The technician this move actually lands the row on — same value the
    // CAS below writes when the caller changed it, else the row's own
    // current tech. Hoisted above the transaction (was computed again
    // inside moveTrx) so the capacity prep just below can read it before
    // any lock is taken.
    const keptTechId = Object.prototype.hasOwnProperty.call(updates, 'technician_id')
      ? updates.technician_id : service.technician_id;
    // A same-day, same-tech WINDOW change also moves this stop's place in
    // the route (Codex round 1 P1 on the mid-route insertion lane, PR
    // #5267): routeOrderInvalidated above only covers a day/tech change, so
    // a picker offer that moved the stop earlier or later in the SAME day
    // (e.g. first-thing -> afternoon) kept the stored route_order untouched
    // — the stop stayed numbered first even though the route it was
    // actually offered at (and will be verified against below) has it
    // somewhere else. Only the START matters for placement; window_end is
    // derived from duration and never itself moves a stop's position.
    const placementWindowChanged = routeOrderInvalidated
      || hhmm(updates.window_start) !== hhmm(service.window_start);

    // Mid-route insertion certification — single-visit public reschedule
    // ONLY (owner 2026-09-28; docs/public-route-contracts.md). Without this,
    // a move that changed this stop's place in the route (day, tech, OR
    // window — placementWindowChanged above) either nulls route_order
    // (day/tech) or silently keeps the OLD stored number (window-only) —
    // wrong either way when the picker offered, and the customer picked, a
    // slot BETWEEN two existing stops (reschedule-public.js's own
    // capacityPlacement on its offer build). options.capacityPlacement
    // scopes this to that ONE caller (admin dispatch, auto-dispatch,
    // rain-out and SMS-reply reschedule never set it, so they are
    // byte-identical either way); the live policy itself is re-read HERE
    // from the same canonical reader createSelfBooking's own commit uses
    // (routes/booking.js's bookInsertionOffersLive) rather than trusted
    // from the caller or anything client-supplied — this surface verifies
    // no slot_sig at all (see buildAvailabilityForService). Mirrors
    // createSelfBooking exactly: prepared (traffic spent) BEFORE any lock,
    // verified under the SAME tech-day lock rung 3 already takes below,
    // persisted only after the row's own CAS write lands.
    // prepareArrivalCapacity({serviceId, ...}) — not `prospective` — reads
    // the row's OWN current stored state and applies `date`/`technicianId`
    // as changes on top (loadArrivalRouteContext), so it already handles a
    // row staying on its own current route (a window-only move never
    // touches `date`/`technicianId` here) exactly like a day/tech move —
    // nothing extra needed for that case.
    //
    // !service.visit_id: a grouped visit's own move never reaches here
    // (moveVisitAsUnit forwards options — including capacityPlacement —
    // unchanged into ITS OWN per-member rebooker.reschedule() calls, each
    // tagged visitPolicy:'single' so THIS pre-read's visit_id check above
    // is skipped; evaluateArrivalPlacement's targetUnroutable refuses any
    // row still sharing a visit_id with another live stop, which would
    // fail the whole unit move on its first member the moment this gate is
    // live). A visit the unit mover found solo at lock time (soloVisitRecheck,
    // stale visit_id at this pre-read) is a deliberate skip too — it falls
    // back to the append-only clear above like every grouped-adjacent case.
    let preparedCapacity = null;
    if (options.capacityPlacement === true && placementWindowChanged && keptTechId
      && updates.window_start && occupancyGateEnd && !service.visit_id
      && require('../routes/booking')._internals.bookInsertionOffersLive()) {
      preparedCapacity = await prepareArrivalCapacity({
        serviceId,
        date: newDateStr,
        technicianId: keptTechId,
        // The row's NEW window as a change, not only an evaluation option:
        // loadArrivalRouteContext sets insertTarget (try every position)
        // from changes.window_start on a same-day same-tech move; without it
        // the stop is evaluated at its old route_order (Codex r3 P1, #5267).
        changes: { window_start: updates.window_start, window_end: occupancyGateEnd },
        ...(releasesHold ? { forceInsert: true } : {}),
        windowStart: updates.window_start,
        windowEnd: occupancyGateEnd,
        durationMinutes: service.estimated_duration_minutes || undefined,
      });
    }

    // Staff-advisory overlap mode (options.overlapAdvisory — the admin
    // dispatch reschedule passes it; owner ruling 2026-08-25: staff-side
    // saves never block on schedule conflicts): an occupancy clash below
    // commits the move and the result carries a warning naming the date.
    // Customer-facing callers (public reschedule/re-service, rain-out,
    // reschedule-sms) omit the option and keep the hard SLOT_TAKEN 409s.
    // Blackout/past-window validation and the concurrency CAS are NOT
    // advisory at any setting.
    const overlapAdvisory = options.overlapAdvisory === true;
    let overlapWarned = false;
    let arrivalWarning = null;
    // Office-move work-day warnings (assertAssignableSlotTechnician); a Set so a
    // deadlock retry that re-runs the body never doubles a line.
    const offDayWarnings = new Set();
    const useArrivalWindows = overlapAdvisory && options.adminWindowRules === true && arrivalWindowRoutingEnabled();
    // `locationsReady`: a caller already holding the scheduling locks looked the address up first (linked-visits-move.js).
    if (useArrivalWindows && updates.window_start) await preloadServiceLocations(readConn, [serviceId], { cacheOnly: options.locationsReady });
    // Road times for the landing hour (save road buy): an ADMIN caller
    // (`options.roadSpender` = the staff user, set by the admin routes only)
    // buys the legs the move's check and route number read, BEFORE the
    // transaction, so no Google call runs under a lock.
    if ((useArrivalWindows || options.placeInRoute === true) && updates.window_start && options.roadSpender && keptTechId) {
      await require('./scheduling/save-road-buy').buyRoadsBeforeSave({
        spender: options.roadSpender, serviceId, changes: updates, date: newDateStr, technicianId: keptTechId,
        windowStart: updates.window_start, windowEnd: occupancyGateEnd, check: useArrivalWindows,
        excludeServiceIds: (options.excludeServiceIds || []).map(String),
      });
    }
    // The technician on the COMMITTED row (RETURNING off the CAS write).
    let committedTechId = null;

    // Deadlock victim retry (codex #3609 r26 P2): the solo-visit recheck
    // takes the row's stop lock AFTER this transaction's tech-day lock,
    // while a grouping write (retired 2026-10-22) held the stop lock and re-pointed members
    // through assignDispatchJob (tech-day). Postgres aborts one side with
    // 40P01; the grouping writer already retries, so this side must too or
    // a chosen-victim reschedule fails instead of re-entering the
    // membership check. Nothing committed on a 40P01 abort.
    const moveTrx = async (body) => {
      if (options.trx) return body(options.trx);
      for (let attempt = 0; ; attempt += 1) {
        try {
          return await db.transaction(body);
        } catch (err) {
          if (err && err.code === '40P01' && attempt < 2) { overlapWarned = false; offDayWarnings.clear(); continue; }
          throw err;
        }
      }
    };
    await moveTrx(async (trx) => {
      // The kept technician's route is real — writing 'confirmed' on top
      // of an overlapping job double-books them deterministically (the
      // customer picked from offers that never checked the route). Hoisted
      // above (see keptTechId comment before moveTrx) — same value, read
      // once.
      // COARSEST scheduling lock FIRST (rung 1): date-wide occupancy lock runs
      // for every timed move AND every untimed date change so concurrent moves
      // onto a source date serialize before tech locks or row locks. See the
      // ORDERING CONTRACT in scheduling/occupancy.js.
      await acquireMoveOccupancyLocks(trx, options, originalDate, newDateStr, updates.window_start, occupancyGateEnd);
      if (updates.window_start && occupancyGateEnd) {
        // Fence both the kept route and unassigned capacity against U↔T
        // assignment changes. The helper dedupes a techless target.
        await lockTechDays(trx, [
          { techId: keptTechId, date: newDateStr },
          { techId: null, date: newDateStr },
        ]);
      }
      // Caller-supplied pre-move guard (the call applier's customer/property/
      // call row locks) — AFTER rung 1, BEFORE this transaction's first row
      // lock. Running it at transaction entry inverted the ORDERING CONTRACT
      // above: a staff create takes date-occupancy -> customer rows while this
      // side held the customer row and waited on date-occupancy, a direct
      // deadlock cycle that aborted the non-retried call application (GH codex
      // #4204 r5 P1). Nothing here writes, so the later CAS is unaffected.
      if (typeof options.beforeMove === 'function') await options.beforeMove(trx);
      if (soloVisitRecheck) {
        // AFTER rung 1 / the tech lock and BEFORE every row lock (the
        // 'visit.stop' key is outside the occupancy ORDERING CONTRACT; the
        // admin editor takes it in the same relative position, so the two
        // writers never invert). Under the row's stop lock (serializes with
        // every visit writer), an OPEN visit that now has another live
        // member is a whole-visit move: surface it like the ungrouped
        // membership miss so reschedule() re-enters through the unit
        // mover. A stop that moved under us gets the same remedy.
        const vg = require('./visit-groups');
        try {
          await vg.lockStopForRow(trx, serviceId);
        } catch (lockErr) {
          if (lockErr && lockErr.code === 'VISIT_STOP_MOVED') {
            throw Object.assign(new Error('Cannot reschedule — the visit changed concurrently'), { statusCode: 409, code: 'VISIT_MEMBERSHIP_CHANGED' });
          }
          throw lockErr;
        }
        // The row's CURRENT visit under the lock, never the stale pre-read
        // (codex #3609 r28 P1): a split-and-rejoin lands the row in visit B
        // while service.visit_id still names A — counting A would let this
        // single move rip the row out of B.
        const lockedSolo = await trx('scheduled_services').where({ id: serviceId }).first('visit_id');
        const currentVisitId = lockedSolo ? lockedSolo.visit_id : service.visit_id;
        if (String(currentVisitId || '') !== String(service.visit_id || '')) {
          throw Object.assign(new Error('Cannot reschedule — the visit changed concurrently'), { statusCode: 409, code: 'VISIT_MEMBERSHIP_CHANGED' });
        }
        // Re-run the complete frozen verdict under the stop lock. Status alone
        // misses a still-open visit whose packet/artifact/payment or completion
        // claim appeared after moveVisitAsUnit returned its solo fallback.
        const verdict = await vg.frozenVisitVerdict(trx, currentVisitId);
        if (verdict.frozen) {
          throw Object.assign(new Error('This visit already has an issued link, records or a payment in progress — finish it, or contact the office to move it.'), { statusCode: 409, code: 'VISIT_FROZEN_MOVE_UNSUPPORTED', isOperational: true, reason: verdict.reason });
        }
        const visit = currentVisitId ? await trx('service_visits').where({ id: currentVisitId }).first('status') : null;
        if (visit && String(visit.status) === 'open') {
          const members = await vg.openMembers(trx, currentVisitId);
          if (members.some((m) => String(m.id) !== String(serviceId))) {
            throw Object.assign(new Error('Cannot reschedule — another service joined this visit concurrently'), { statusCode: 409, code: 'VISIT_MEMBERSHIP_CHANGED' });
          }
        }
      }
      // Unit-move exclusion contract (codex #3609 r5): the rows a batch
      // mover hides from the occupancy probes (excludeServiceIds) must
      // still sit at the snapshot the plan was built from. Lock them FOR
      // UPDATE inside THIS transaction and verify; they stay locked through
      // the conflict checks and the write, so a sibling split and re-booked
      // into this target cannot slip between the check and the commit.
      if (Array.isArray(options.excludeExpect) && options.excludeExpect.length) {
        // The moving row is locked TOGETHER with the excluded rows, in id
        // order (ORDER BY id under FOR UPDATE locks in output order), so two
        // concurrent unit moves tapping different members of one visit take
        // the same row locks in the same sequence — no A-then-B / B-then-A
        // deadlock between their primary transactions (codex r6).
        const ids = [...new Set([String(serviceId), ...options.excludeExpect.map((x) => String(x.id))])].sort();
        const rows = await trx('scheduled_services').whereIn('id', ids).orderBy('id').forUpdate()
          .select('id', 'visit_id', 'scheduled_date', 'window_start', 'window_end', 'status', 'technician_id', 'auto_dispatch_locked', 'auto_dispatch_excluded');
        // A durable completion claim on ANY member (local codex audit P0):
        // the legacy /complete handler claims service_completion_attempts
        // under the row's stop lock and then completes the row where it
        // sits — this move must not commit underneath its side effects.
        // The unit mover refused live claims when it planned; this repeats
        // it under THIS member's row locks for a claim that landed since:
        // the primary ⇒ nothing moved; a sibling ⇒ a reported failed member
        // the detach seam separates. No catch — an unreadable ledger fails
        // the move, never opens it.
        const liveClaim = await trx('service_completion_attempts').whereIn('service_id', ids)
          .whereIn('status', require('./visit-groups').LIVE_COMPLETION_CLAIM_STATUSES).first('id', 'service_id');
        if (liveClaim) {
          throw Object.assign(new Error('Cannot move this stop: a grouped service is being completed — try again after it finishes'), {
            statusCode: 409, isOperational: true, code: 'VISIT_COMPLETION_IN_FLIGHT', memberId: liveClaim.service_id,
          });
        }
        const norm = (v) => (v ? String(v).slice(0, 5) : null);
        const day = (v) => (v ? String(v instanceof Date ? v.toISOString() : v).slice(0, 10) : null);
        for (const exp of options.excludeExpect) {
          const cur = rows.find((r) => String(r.id) === String(exp.id));
          // Any extra key the caller snapshots (status, the auto-dispatch
          // opt-out flags) is part of the contract too.
          const extras = Object.keys(exp).filter((k) => !['id', 'visit_id', 'scheduled_date', 'window_start', 'window_end'].includes(k));
          const same = cur
            && (exp.visit_id === undefined || String(cur.visit_id || '') === String(exp.visit_id || ''))
            && day(cur.scheduled_date) === day(exp.scheduled_date)
            && (exp.window_start === undefined || norm(cur.window_start) === norm(exp.window_start))
            // An absent end in the contract = "derived by the rebooker" (a
            // start-only landing); it is not compared (codex #3609 r11).
            && (exp.window_end === undefined || norm(cur.window_end) === norm(exp.window_end))
            && extras.every((k) => (cur[k] === null || cur[k] === undefined ? null : cur[k]) === (exp[k] === undefined ? null : exp[k]));
          if (!same) {
            throw Object.assign(new Error('Cannot move this stop: a grouped service changed while the move was being planned — try again'), {
              statusCode: 409, isOperational: true, code: 'VISIT_PLAN_STALE', memberId: exp.id,
            });
          }
        }
      }
      const sharedHourAllowed = isSharedArrivalMoveAllowed({ initiatedBy, options, service, keptTechId, overlapAdvisory });
      const coVisitSameHourAllowed = isCoVisitSameHourMoveAllowed({ initiatedBy, options, service, keptTechId, overlapAdvisory });
      await maybeApplyRescheduleMakeRoom(trx, {
        options, service, serviceId, keptTechId, newDateStr, updates, occupancyGateEnd, useArrivalWindows, sharedHourAllowed,
      });
      let sharedRouteOrder = null;
      const movedIds = [...new Set([serviceId, ...(options.excludeServiceIds || [])].map(String))];
      const routeProof = await proveMovedHour(trx, {
        options, row: service, techId: keptTechId, date: newDateStr, windowStart: updates.window_start, windowEnd: occupancyGateEnd, excludeServiceIds: movedIds,
      });
      if (shouldRunKeptTechOverlap({ keptTechId, updates, occupancyGateEnd, useArrivalWindows, sharedHourAllowed, coVisitSameHourAllowed })) {
        // Visit members move together (moveVisitAsUnit passes them in
        // excludeServiceIds) — a chained sibling's OLD slot is not a
        // conflict for the shifted primary (codex #3609 r1).
        const overlap = await techRouteOverlap(trx, { date: newDateStr, techId: keptTechId, start: updates.window_start, end: occupancyGateEnd, excludeIds: [...movedIds, ...routeProof.ids] });
        if (overlap) {
          if (!overlapAdvisory) {
            throw Object.assign(new Error('That window conflicts with another job on the technician\'s route'), {
              statusCode: 409,
              isOperational: true,
              code: 'SLOT_TAKEN',
            });
          }
          overlapWarned = true;
        }
      }

      // Tech-blind occupancy (shared module): the kept-tech WHERE above can
      // never match technician-NULL rows, and the whole check was skipped
      // when keptTechId was null (reachable via rain-out and reschedule-sms
      // on techless rows) — a public reschedule landed the clash silently.
      // One active tech means ANY overlap is a real double-booking. Status
      // set matches the tech check above (completed excluded — a done
      // morning visit must not block an afternoon move). Batch movers
      // (rain-out route pushes) pass options.excludeServiceIds so the
      // visits moving in the same sweep don't collide with their own
      // pre-move positions.
      if (updates.window_start && occupancyGateEnd) {
        // The shared probe owns customer travel and admin arrival/capacity,
        // keeping Preview and Apply on one policy.
        const travel = options.travelGap === true ? await resolveStopCoords(trx, serviceId) : undefined;
        const probeExcludeIds = [...movedIds, ...routeProof.ids];
        const { rows: occupancyClash, snapshot } = await probeMoveConflicts({
          conn: trx,
          target: {
            id: serviceId,
            date: newDateStr,
            windowStart: updates.window_start,
            windowEnd: occupancyGateEnd,
            technicianId: keptTechId,
            allowArrivalGrace: placementWindowChanged,
            changes: updates,
          },
          excludeServiceIds: probeExcludeIds,
          options,
          travel,
        });
        // Present means exact; [] asserts clear under the occupancy lock.
        assertConflictSnapshot(snapshot, options);
        const sharedCheck = await resolveSharedArrivalRebookerClash({
          trx, service, serviceId, keptTechId, newDateStr, updates, occupancyGateEnd, excludeServiceIds: probeExcludeIds,
          occupancyClash, sharedHourAllowed, coVisitSameHourAllowed, initiatedBy, deferSharedArrivalCheckToCaller: isCallerTrxDeferral(options),
        });
        sharedRouteOrder = sharedCheck.routeOrder;
        if (shouldRejectOccupancy(occupancyClash, sharedCheck)) {
          arrivalWarning = occupancyClash[0]?.warning || null;
          if (!overlapAdvisory) {
            // Same failure mode as the kept-tech check so every caller's
            // 409/SLOT_TAKEN handling works unchanged.
            throw Object.assign(new Error('That window conflicts with another job on the technician\'s route'), {
              statusCode: 409,
              isOperational: true,
              code: 'SLOT_TAKEN',
            });
          }
          overlapWarned = true;
        }
      } else {
        assertConflictSnapshot([], options);
      }

      // Save-time eligibility (422 TECH_NOT_ASSIGNABLE) on the same trx that
      // writes it — a slot offered before the tech went prospective/inactive/
      // office-only cannot land here. Checked whenever this move changes the
      // TECHNICIAN or lands the row on a different DATE: a date-only move
      // keeps the same tech, but that tech may be marked out on the NEW date
      // (tech-out P1) — keptTechId is the tech the row will actually carry
      // after this commit either way. A same-date, same-tech window-only
      // edit stays untouched: no new query.
      // GATE_TECH_SHIFT_HOURS (shiftRead): an automatic (non-admin) move obeys
      // the kept technician's shift hours. The office's own move does not: the
      // office decides, and is told (D4 part 3c: `landed`). A visit group moves its members
      // through this function one by one (skipVisitSeam), and may name a
      // technician this call does not see, so a member is not judged or told
      // alone here: an automatic move of the group is judged as one unit (D4
      // part 3b-2b), the office's own is told by the unit (unitOfficeLines).
      // With shiftRead, a move that changes only the hours is checked too. The
      // day and the technician are the same, but the new hours may be outside
      // the shift: an automatic move is refused, the office's own is told.
      const techChangeForEligibility = Object.prototype.hasOwnProperty.call(updates, 'technician_id');
      const unitMember = options.skipVisitSeam === true;
      const shiftRead = !unitMember && techShiftHoursLive();
      const hoursMoveForShift = shiftRead && hoursChangedBy(updates, service);
      const dayOrTechMove = techChangeForEligibility || !sameDayTarget;
      const eligibilityChecked = dayOrTechMove || hoursMoveForShift;
      if (eligibilityChecked) {
        // An hours-only move is judged, or told, on the shift alone (shiftOnly): the
        // day's other rules were not asked of it before, and are not asked now.
        // `landed`: the row as this move leaves it. An automatic move is judged on it
        // (`block`); the office's own move is told when the shift does not hold it,
        // but not for a grouped stop's member (`unitMember`, officeSlotTechnician).
        const landed = { window_start: updates.window_start, window_end: updates.window_end, estimated_duration_minutes: service.estimated_duration_minutes };
        await assertAssignableSlotTechnician(keptTechId, trx, newDateStr, { initiatedBy, warnings: offDayWarnings, shiftOnly: !dayOrTechMove,
          block: shiftRead ? landed : null, landed, unitMember });
      }
      // The shift check judged the technician and the length of the unlocked
      // pre-read, or told the office about them. The write below pins both
      // (shiftJudged), so a reassignment or a length edit that landed since
      // misses, as every other pinned field does: the office's line is then about
      // the row its move wrote.
      const shiftJudged = shiftRead && eligibilityChecked;
      // Caller-supplied guard for THIS row on the move transaction (auto-dispatch
      // re-reads the receiving tech's capabilities here; the unit mover runs the
      // matching options.memberGuard for grouped members). Refuses before the
      // first write; nothing to undo. `destination` is where THIS row lands —
      // for a grouped member, its own derived window — so a guard can judge
      // the placement being written rather than the caller's plan.
      if (typeof options.moveGuard === 'function') {
        await options.moveGuard({ trx, technicianId: keptTechId, service, destination: { date: newDateStr, windowStart: updates.window_start } });
      }
      await assertAutomatedVisitMovesAllowed(trx, [{ id: serviceId, date: newDateStr, windowStart: updates.window_start }], { initiatedBy });
      // Row lock on the moving stop itself, immediately before verify
      // (Codex round 1 P1 on PR #5267, PRRT_kwDOR3YQi86mzgqH):
      // verifyArrivalCapacity's own row lock only covers the DESTINATION
      // day/tech (prepared.options.date) — this row is still on its OLD
      // date at this point, so nothing above locks it, and the CAS
      // predicate below never pins duration/address/service_type. Without
      // this, a concurrent edit to any of those (an admin schedule save
      // landing between the outer pre-read and this verify) could commit a
      // route order certified against data that was already stale. Same
      // relative position — right before a guard/verify step, after the
      // tech-day fence — rescheduleSeries's own moveGuard lock takes
      // (`.forUpdate().first()` a few hundred lines below). Locking (not
      // re-reading its columns) is enough: verifyArrivalCapacity's own
      // loadArrivalRouteContext call re-reads this row fresh a few lines
      // below, on the SAME trx, so it sees whatever this lock is holding
      // steady — a concurrent editor now blocks behind it instead of
      // racing it.
      if (preparedCapacity) {
        await trx('scheduled_services').where({ id: serviceId }).forUpdate().first('id');
      }
      // Re-verify the prepared insertion under the SAME tech-day lock rung 3
      // already took above — same relative position createSelfBooking
      // verifies at (right before the write that depends on it). A changed
      // route fingerprint, an infeasible live fit, or a technician who
      // stopped qualifying since prepare refuses with the standard
      // capacityError 409 ("pick another appointment") instead of silently
      // committing an unnumbered stop. serviceTypes omitted: unlike
      // createSelfBooking (a funnel label with no catalog row yet), this
      // row already carries its own service_type, and assertCapacityEligibility
      // falls back to [context.target] when serviceTypes is undefined —
      // both read fresh off the row lock above via loadArrivalRouteContext.
      const capacityCommitFit = preparedCapacity
        ? await verifyArrivalCapacity(preparedCapacity, {
          conn: trx,
          windowStart: updates.window_start,
          windowEnd: occupancyGateEnd,
          durationMinutes: service.estimated_duration_minutes || undefined,
          // GRACE-EXEMPT: no arrivalGraceMinutes here (owner ruling 2026-09-28, scope cut
          // Codex r1 P1 #5314): public reschedule's own commit runs a STRICT
          // pre-verify travel probe (probeMoveConflicts) a grace-kept slot
          // would fail before this check ever ran — grace is estimate-picker
          // and /book only (GATE_BOOK_ARRIVAL_GRACE, 2026-09-29: /book's
          // createSelfBooking waives the same clashes in its own probe; this
          // rebooker probe does not yet, so public reschedule stays strict).
          // See scheduling/policy.js and find-time.js's packCapacityEnds.
        })
        : null;
      // A reviewed move also pins the route whose destination was probed.
      // A tech CHANGE pins the observed prior technician in the CAS: the
      // pre-read is unlocked, and a dispatch reassignment A→B landing
      // between read and write would otherwise let this move commit and
      // name A as the "from" tech in the notice while B, the real holder,
      // hears nothing. A raced reassignment misses and surfaces the
      // concurrent-change 409 like every other CAS field.
      const techChangeRequested = Object.prototype.hasOwnProperty.call(updates, 'technician_id')
        && (updates.technician_id || null) !== (service.technician_id || null);
      // Second technician: a technician-scoped occupancy probe judged keptTechId's
      // route, taken from the same unlocked pre-read. A reassignment A→B that
      // committed before this move's locks would have the probe check A's route
      // while the row is saved on B — so while the scope is in effect the CAS pins
      // the observed technician too (the same concurrent-change 409). Gate off or
      // an unscoped probe: no extra predicate, byte for byte. A shift check
      // (shiftJudged above) judged the observed technician the same way.
      const scopedProbeInEffect = isScopedProbeInEffect({ keptTechId, updates, occupancyGateEnd, options, sharedHourAllowed, coVisitSameHourAllowed });
      const committedRows = await applyTrackLifecycleCas(
        trx('scheduled_services')
          .where(techChangeRequested || scopedProbeInEffect || shiftJudged
            || Object.prototype.hasOwnProperty.call(options, 'expectConflictSnapshot')
            ? { technician_id: service.technician_id ?? null } : {})
          // The full observed tracker/lifecycle snapshot is in the CAS (see
          // applyTrackLifecycleCas): the lifecycleRewound decision above
          // came from the outer read, and tracker writers advance state and
          // stamps WITHOUT touching status — a status-only match would let
          // this move commit while carrying freshly written lifecycle state
          // onto the new date. Any tracker change makes the write miss and
          // surface the concurrent-change 409 below instead.
          .where({ id: serviceId, status: service.status })
          // A pending landing clears the confirmation receipt. Pin the
          // observed flag so a customer confirmation arriving after the
          // pre-read wins instead of being overwritten by this move.
          .where(options.pendingConfirmation === true
            ? { customer_confirmed: service.customer_confirmed ?? null }
            : {})
          .whereIn('status', Array.from(allowedStatuses)),
        service,
      )
        // Optional caller-supplied expected-state predicate (e.g. auto-dispatch
        // passing the locked/excluded flags + original date) so a concurrent
        // operator lock/move is caught atomically here, not just by a prior read.
        // .where({}) is a no-op, so callers that omit it are unaffected.
        .where(options.expect || {})
        // The reschedule_log row below freezes the moved occurrence's slot AND scope
        // (service + property) from this pre-read, which is unlocked: an Edit
        // Appointment save landing in between would record a slot/scope pair that
        // never existed (Codex #5610 r3-r4). Pin the observed occurrence, as the call
        // reschedule path does (call-reschedule-apply expect) — a raced edit misses
        // and surfaces the concurrent-change 409 below.
        .where({
          scheduled_date: dateOnlyString(service.scheduled_date) ?? null,
          window_start: service.window_start ?? null,
          window_end: service.window_end ?? null,
          service_type: service.service_type ?? null,
          service_id: service.service_id ?? null,
          property_id: service.property_id ?? null,
          // the account the log row is filed under (a racing customer merge repoints it)
          customer_id: service.customer_id ?? null,
          ...holdCasWhere,
        })
        // Ungrouped at the pre-read ⇒ must still be ungrouped at the write
        // (knex renders null as IS NULL); see membershipFenced above.
        .where(membershipFenced ? { visit_id: null } : {})
        // When the occupancy gate derived its span FROM the duration (null
        // stored end), pin that duration in the CAS: a concurrent
        // duration-only edit (admin editor commits exactly that) would
        // otherwise leave the probe checking the OLD span while the final
        // row occupies the new one — the tail lands unchecked (codex #3377
        // P1). The advisory locks can't serialize this: the duration editor
        // doesn't take them. A raced edit makes the write miss and surface
        // the concurrent-change 409 below, same as every other CAS field.
        // The shift check's block ends at the later of the stored end and the
        // start plus this length, so it pins the length too (shiftJudged).
        .where((!windowEnd && occupancyGateEnd) || shiftJudged
          ? { estimated_duration_minutes: service.estimated_duration_minutes ?? null }
          : {})
        .update({
          ...updates,
          // Day-only promise (B3): the intent of this move, written by this same UPDATE.
          ...moveIntentColumns(trx, options, {
            slotChanged: slotChangedBy(service, updates, newDateStr), assessment: await customerMoveAssessment(trx, options, service),
          }),
          track_token_expires_at: scheduledServiceTrackTokenExpiry(trx, newDate, windowEnd),
          // The move's own change time (same stamp the series path writes):
          // SMS follow-up proves a move by the row changing after the request.
          updated_at: new Date(),
        })
        // The technician on the COMMITTED row: a same-tech move's notice goes
        // to whoever actually holds the visit now, not the unlocked pre-read.
        .returning(['id', 'technician_id']);
      const updated = committedRows.length;
      committedTechId = committedRows[0]?.technician_id || null;
      if (updated === 0) {
        if (membershipFenced) {
          const now = await trx('scheduled_services').where({ id: serviceId }).first('visit_id');
          if (now && now.visit_id) {
            throw Object.assign(new Error('Cannot reschedule — the service was grouped into a visit concurrently'), {
              statusCode: 409,
              code: 'VISIT_MEMBERSHIP_CHANGED',
            });
          }
        }
        throw Object.assign(new Error('Cannot reschedule — job transitioned to a non-reschedulable state concurrently'), {
          statusCode: 409,
        });
      }

      // A visit that carries a limited area add-on keeps no verdict from its old day: the add-on's yearly limit is judged on the NEW
      // day at the place, with this row's CAS write holding it locked (a limit reached rolls the whole move back; a time-only move,
      // a same-day move and a visit with no limited add-on cost nothing). Staff get the dates; a customer, SMS, voice or automatic
      // caller gets the office hand-off (area-addon-limits.js assertMovedVisitLimitsOpen).
      await require('./area-addon-limits').assertMovedVisitLimitsOpen(trx, { visitId: serviceId, visit: service, scheduledDate: newDateStr, staff: initiatedBy === 'admin' });

      // Apply the certified order now that the row's own CAS write landed —
      // persistArrivalOrder re-numbers every stop in the verified order,
      // THIS row included, overwriting the route_order the clear above just
      // wrote null (same "insert row, then persist" sequencing createSelfBooking
      // uses). Never reached when capacityCommitFit is null (gate off, a
      // same-day/same-tech move, or no technician) — route_order stays null,
      // byte-identical to today.
      await persistRescheduleRouteOrder(trx, {
        capacityCommitFit, sharedRouteOrder, newDateStr, serviceId, placementWindowChanged, useArrivalWindows, options, overlapAdvisory,
      });
      await pickerRoute.keepProvenOrder(trx, routeProof, serviceId);
      if (routeOrderInvalidated && service.technician_id) await clearLoneSourceDayRouteOrder(trx, { date: originalDate, technicianId: service.technician_id });
      await require('./scheduling/same-hour-tie-order').reconcileSameHourTiesAfterReschedule(trx, { routeOrderInvalidated, placementWindowChanged, originalDate, originalTechId: service.technician_id, newDateStr, committedTechId });

      if (service.status !== landedStatus) {
        await trx('job_status_history').insert({
          job_id: serviceId,
          from_status: service.status,
          to_status: landedStatus,
          transitioned_by: null,
        });
      }

      await trx('reschedule_log').insert({
        scheduled_service_id: serviceId,
        customer_id: service.customer_id,
        original_date: originalDate,
        new_date: newDate,
        reason_code: reason,
        initiated_by: initiatedBy,
        original_window: service.window_start ? `${service.window_start}-${service.window_end}` : null,
        new_window: win.start ? `${win.start}-${win.end}` : null,
        // the moved occurrence's own scope, frozen at the move (a later edit of the row never rewrites it)
        // the slot above and this scope are one snapshot, pinned by the CAS
        occurrence_service_type: service.service_type || null,
        occurrence_service_id: service.service_id || null,
        occurrence_property_id: service.property_id || null,
        occurrence_technician_id: service.technician_id || null,
      });
      // An unassigned visit that gains a technician here closes its open
      // unassigned_overdue alerts in this transaction, as assignDispatchJob
      // does (the CAS above pinned the prior technician, so "unassigned" is
      // the committed starting point). Removing a technician resolves nothing.
      if (techChangeRequested && !service.technician_id && updates.technician_id) {
        await require('./dispatch-alerts').autoResolveUnassignedAlertsForJob({ jobId: serviceId, resolvedBy: options.actorId || null, trx });
      }
      // A flagged ("not closed out") visit that is moved to a new time is rebooked:
      // settle its open flagged rows — the one just written included, when this move
      // is itself a no-show Quick Move — and close its card. Savepoint-confined and
      // best-effort inside the helper; never blocks the move. Only when the slot
      // changed: a technician-only move at the same date and window is not a rebooking.
      const notClosedOut = require('./not-closed-out');
      const targetSlot = { date: newDate, start: win.start || service.window_start, end: win.start ? win.end : service.window_end };
      if (notClosedOut.slotChanged({ date: originalDate, start: service.window_start, end: service.window_end }, targetSlot)) {
        await notClosedOut.resolveForService({
          serviceId, resolution: 'rebooked', resolvedBy: initiatedBy, trx,
        });
        await require('./dispatch-alerts').autoResolveOverdueAlertsForReschedule({
          jobId: serviceId, newDate: targetSlot.date, newWindowStart: targetSlot.start, newWindowEnd: targetSlot.end, resolvedBy: options.actorId, initiatedBy, arrivedAt: hasFieldWork(service), trx,
        });
      }
    });

    const postCommit = () => this.finishSingleReschedulePostCommit({
      serviceId, service, updates, originalDate, newDateStr, committedTechId, landedStatus, wasLive, lifecycleRewound, initiatedBy, options,
    });
    if (!options.trx) await postCommit();

    const baseResult = {
      success: true, originalDate, newDate, previousStatus: service.status, landedStatus, technicianId: committedTechId,
      ...(options.trx ? { postCommit } : {}),
    };
    if (overlapWarned || offDayWarnings.size) {
      const { slotOverlapWarning } = require('./scheduling/window-rules');
      return {
        ...baseResult,
        warnings: [...(overlapWarned ? [arrivalWarning || slotOverlapWarning(newDateStr)] : []), ...offDayWarnings],
      };
    }
    return baseResult;
  }

  notifyTechAfterSingleMove({ serviceId, service, updates, newDateStr, committedTechId, initiatedBy, options }) {
    if (options.suppressTechNotice === true) return;
    try {
      const techNotices = require('./tech-visit-notifications');
      const noticeActor = options.actorId || initiatedBy || null;
      const priorTechId = service.technician_id || null;
      const noticeTechChanged = Object.prototype.hasOwnProperty.call(options, 'technicianId')
        && (options.technicianId || null) !== priorTechId;
      if (noticeTechChanged) {
        void techNotices.notifyAssignmentChange({
          visitId: serviceId, fromTechId: priorTechId, toTechId: options.technicianId || null, actorId: noticeActor,
          snapshot: { date: newDateStr, windowStart: updates.window_start, windowEnd: updates.window_end },
          previous: { date: service.scheduled_date, windowStart: service.window_start, windowEnd: service.window_end },
        });
      } else if (committedTechId) {
        const priorDay = service.scheduled_date instanceof Date
          ? service.scheduled_date.toISOString().slice(0, 10)
          : String(service.scheduled_date).slice(0, 10);
        const hhmm = (v) => (v ? String(v).slice(0, 5) : null);
        const slotChanged = priorDay !== newDateStr
          || hhmm(updates.window_start) !== hhmm(service.window_start)
          || hhmm(updates.window_end) !== hhmm(service.window_end);
        if (slotChanged) {
          void techNotices.notifyVisitRescheduled({
            visitId: serviceId,
            technicianId: committedTechId,
            actorId: noticeActor,
            previous: { date: service.scheduled_date, windowStart: service.window_start, windowEnd: service.window_end },
            snapshot: { date: newDateStr, windowStart: updates.window_start, windowEnd: updates.window_end },
          });
        }
      }
    } catch (noticeErr) {
      logger.warn(`[rebooker] tech notice failed for ${serviceId} (move already committed): ${noticeErr.message}`);
    }
  }

  async finishSingleReschedulePostCommit({
    serviceId, service, updates, originalDate, newDateStr, committedTechId, landedStatus, wasLive, lifecycleRewound, initiatedBy, options,
  }) {
    this.notifyTechAfterSingleMove({ serviceId, service, updates, newDateStr, committedTechId, initiatedBy, options });
    if (wasLive || lifecycleRewound) {
      if (service.technician_id) {
        try {
          await clearTechCurrentJob({ tech_id: service.technician_id, current_job_id: serviceId, status: 'idle' });
        } catch (err) {
          logger.error(`[rebooker] tech_status clear after live reschedule failed for ${serviceId}: ${err.message}`);
        }
      }
      emitCustomerJobRefresh({ ...service, ...updates, id: serviceId }, landedStatus);
    }

    const followUpReport = {};
    try {
      const shifted = options.skipCallFollowUpShift ? 0 : await shiftCallFollowUpsForParentMove({
        conn: db,
        parentServiceId: serviceId,
        fromDate: originalDate,
        toDate: newDateStr,
        noticeActorId: options.actorId || initiatedBy || null,
        suppressTechNotice: options.suppressTechNotice === true,
        report: followUpReport,
        shiftLive: automaticShiftLive(initiatedBy),
        holdOfficeHour: isNightWriter(initiatedBy),
      });
      if (shifted > 0) {
        logger.info(`[rebooker] shifted ${shifted} call-created follow-up visit(s) with parent ${serviceId} (-> ${newDateStr})`);
      }
    } catch (err) {
      logger.error(`[rebooker] call follow-up shift failed for ${serviceId}: ${err.message}`);
    }

    try {
      await recordAutoRescheduleEscalation(db, {
        serviceId,
        customerId: service.customer_id,
        initiatedBy,
        originalDate,
        newDate: newDateStr,
        originalWindow: service.window_start ? `${service.window_start}-${service.window_end}` : null,
      });
    } catch (escErr) {
      logger.warn(`[rebooker] escalation check failed for ${serviceId} (move already committed): ${escErr.message}`);
    }

    if (options.pendingConfirmation !== true) {
      try {
        const { activateLegacyOutboundReviewRowIfNeeded } = require('./outbound-review-confirm');
        await activateLegacyOutboundReviewRowIfNeeded(db, serviceId, 'rebooker-reschedule');
      } catch (activateErr) {
        logger.warn(`[rebooker] legacy outbound activation failed for ${serviceId}: ${activateErr.message}`);
      }
    }

    if (!options.skipVisitSeam) {
      try {
        await require('./visit-groups').handleChildStopChanged(serviceId);
      } catch (vgErr) {
        logger.warn(`[rebooker] visit-group stop seam failed for ${serviceId}: ${vgErr.message}`);
      }
    }

    invalidateEstimateSlotCaches();
    const changeDates = [originalDate, newDateStr, ...(followUpReport.shifted || []).flatMap(row => [row.previousDate, row.date])];
    if (options.qualityDates) {
      for (const date of changeDates) if (date) options.qualityDates.add(date);
    } else {
      await require('./scheduling/quality-after-change').refreshScheduleQualityAfterChange({
        jobId: serviceId,
        dates: changeDates,
      });
    }
  }

  // Reschedule the dropped occurrence AND every future sibling in the
  // recurring series. The dropped slot becomes the new anchor and every
  // later occurrence is recomputed from it via nextRecurringDate(),
  // so a quarterly series anchored on May 1 dragged to Apr 29 will
  // re-anchor at Apr 29 and shift the next occurrences accordingly.
  // Past + completed/cancelled rows are left untouched.
  //
  // All sibling updates + per-row job_status_history inserts + the
  // reschedule_log row run inside a single trx — either every row
  // shifts and is audited, or none do. We don't go through
  // transitionJobStatus per-sibling because that helper has a strict
  // fromStatus atomic guard meant for live single-job lifecycle
  // events; here we're sweeping a known set of rows we just SELECTed
  // inside the same trx, so a direct UPDATE + history INSERT keeps
  // the audit trail consistent without re-introducing racing checks
  // designed for a different access pattern.
  // GATE_VISIT_HOLD backstop for every series caller: a held anchor is refused unless a person chose the move; when the
  // move commits, the day-14 bell of a released hold closes.
  async rescheduleSeries(serviceId, newDate, newWindow, reason, initiatedBy, options = {}) {
    const releasing = await require('./visit-hold').guardHeldMove(serviceId, { releaseHold: options.releaseHold === true });
    const { anchorBefore, settle, ...moved } = await this.rescheduleSeriesCore(serviceId, newDate, newWindow, reason, initiatedBy, options);
    const postCommit = async () => {
      if (settle) await settle();
      if (releasing) await require('./visit-hold').closeHoldBell(serviceId, 'released');
      if (anchorBefore) this.notifyTechAfterSeriesMove({ service: anchorBefore, moved, initiatedBy, options });
    };
    // options.trx: the caller's transaction, as in reschedule(). The caller runs postCommit once it has committed.
    if (options.trx) return { ...moved, postCommit };
    await postCommit();
    return moved;
  }

  // A whole-plan move tells the technician about the ONE visit that was moved, as a single move does (owner 2026-12-21:
  // 152 plan moves since Oct 2 told nobody). Its later visits are weeks out and get no card. A replayed move and a grouped
  // stop's outer call carry no anchorBefore, so one move is one notice. anchorBefore is the visit as the move's own locked
  // read found it: the technician who holds it now gets the notice.
  notifyTechAfterSeriesMove({ service, moved, initiatedBy, options }) {
    const anchor = (moved.rescheduledOccurrences || []).find((occ) => String(occ.id) === String(service.id));
    if (!anchor) return;
    const committedTechId = Object.prototype.hasOwnProperty.call(options, 'technicianId') ? options.technicianId : service.technician_id;
    this.notifyTechAfterSingleMove({
      serviceId: service.id, service, updates: { window_start: anchor.windowStart, window_end: anchor.windowEnd },
      newDateStr: dateOnly(anchor.date), committedTechId: committedTechId || null, initiatedBy, options,
    });
  }

  async rescheduleSeriesCore(serviceId, newDate, newWindow, reason, initiatedBy, options = {}) {
    // options.trx: every read joins the caller's transaction, and this move is a savepoint in it: a plan that cannot move
    // takes back only its own writes.
    const db = options.trx || require('../models/db');
    const service = await db('scheduled_services').where({ id: serviceId }).first();
    if (!service) throw new Error('Service not found');
    // GATE_VISIT_HOLD: the anchor's hold ends in this move's own UPDATE when a person chose the move (see guardHeldMove).
    const releasesHold = require('./visit-hold').rowIsHeld(service) && options.releaseHold === true;
    // Direct series callers (customer pull-forward, explicit admin series
    // branch) reach the visit-unit choke point too (codex #3609 r1/r3): a
    // grouped anchor is REFUSED with guidance (VISIT_SERIES_MOVE_UNSUPPORTED)
    // until the series_moves-backed visit operation ships; an ungrouped or
    // single-member visit proceeds as a series.
    const carriesVisit = seriesCarriesVisitFor(initiatedBy, options);
    if (options.visitPolicy !== 'single' && service.visit_id) {
      // A retry of a move that already COMMITTED (a carried grouped stop
      // keeps its visit) replays it before any grouped-visit eligibility
      // check: those govern new moves only — a gate flipped off, or a visit
      // that froze since, must not turn a committed move into a reported
      // failure and skip its replay cleanup.
      const committed = await findPriorSeriesMove(db, serviceId, seriesOperationKey(serviceId, newDate, newWindow, options), service, newDate, options.expectAnchor || null);
      if (committed) {
        await replaySeriesMoveCleanup(committed);
        return replaySeriesMoveWithQuality(committed, newDate, serviceId, options);
      }
      const unit = await require('./visit-groups').moveVisitAsUnit({
        rebooker: this, serviceId, service, newDate, newWindow, reason, initiatedBy,
        // The caller asked for a SERIES move explicitly: the primary re-enters
        // rescheduleSeries regardless of the collective choke-point gate.
        // seriesCarriesVisit (GATE_SERIES_MOVE_CARRIES_VISIT, staff): the
        // unit mover keeps its frozen / completion-claim refusals but
        // declines the grouped-anchor refusal — the sweep below carries it.
        options: { ...options, primaryViaSeries: true, ...(carriesVisit ? { seriesCarriesVisit: true } : {}) },
      });
      if (unit) return unit;
    }
    // Staff-advisory overlap mode — same contract as the single path above:
    // occupancy clashes commit and warn (per clashing date); validation and
    // concurrency aborts are unaffected.
    const overlapAdvisory = options.overlapAdvisory === true;
    const overlapWarnDates = new Set();
    // Office-move work-day lines (GATE_TECH_WORK_DAYS): plain warnings only.
    const offDayWarnings = new Set();
    // GATE_TECH_SHIFT_HOURS (D4 part 3b-2c): an automatic (non-admin) series
    // move obeys the shift hours for the stop it places, as a single visit's
    // move does (reschedule: shiftRead). The office's own series move does
    // not: the office decides, and is told (stopShiftLive below).
    const seriesShiftLive = automaticShiftLive(initiatedBy);
    // Today (Eastern): the one day whose shift follows a clock-in (the sweep's stopShiftLive).
    const shiftToday = etDateString();
    // Customer intent reserves the selected visit only. Future cadence dates
    // are work for dispatch, not availability prerequisites for this booking.
    // SMS has no pre-confirmation placement disclosure, so it keeps its
    // existing series policy. Recheck web consent after the route's awaits.
    const deferFuturePlacement = initiatedBy === 'customer_self_serve'
      && require('./auto-dispatch/config').isCustomerRecurringDispatchEnabled();
    if (initiatedBy === 'customer_self_serve'
      && (options.disclosedFuturePlacementDays ?? null) !== (deferFuturePlacement ? 3 : null)) {
      throw Object.assign(new Error('The scheduling details for your plan changed. Please reload and confirm again.'), {
        statusCode: 409, code: 'SCOPE_CHANGED',
      });
    }
    const arrivalWarnings = new Map();
    const useArrivalWindows = overlapAdvisory && options.adminWindowRules === true && arrivalWindowRoutingEnabled();
    const allowedStatuses = options.allowLive === true
      ? new Set([...RESCHEDULABLE_STATUSES, ...LIVE_OVERRIDE_STATUSES])
      : RESCHEDULABLE_STATUSES;
    if (!allowedStatuses.has(service.status)) {
      // Strict callers (no allowLive) get pointed at the
      // single-occurrence path, which the admin route always overrides.
      const hint = LIVE_OVERRIDE_STATUSES.has(service.status)
        ? ' as a series — reschedule this appointment only, then adjust the series from the new date if needed'
        : '';
      throw Object.assign(new Error(`Cannot reschedule a ${service.status} job${hint}`), {
        statusCode: 409,
      });
    }
    // Only the ANCHOR may be live under allowLive — it's the job the
    // staffer is explicitly standing in front of (rain mid-visit, the
    // customer asking to push the cadence). Other live siblings are a
    // different visit actively in progress and stay untouched below.
    const wasLive = LIVE_OVERRIDE_STATUSES.has(service.status);

    const parentId = service.recurring_parent_id || service.id;
    const parent = planRootFor(await db('scheduled_services').where({ id: parentId }).first(), service);
    if (!parent || (!parent.is_recurring && !parent.recurring_pattern)) {
      throw new Error('Service is not part of a recurring series');
    }
    // The schema doesn't enforce parent/customer equality, and this method
    // is reachable from the public bearer-token route — a stale or miswired
    // recurring_parent_id must never let one customer's token mutate
    // another customer's parent row or future visits. Sibling sweep below
    // carries the same customer_id scope.
    if (String(parent.customer_id) !== String(service.customer_id)) {
      throw Object.assign(new Error('Series parent belongs to a different customer — refusing to shift'), {
        statusCode: 409,
      });
    }

    const win = parseWindow(newWindow);

    // Same target validation as reschedule(): a past (or same-day elapsed)
    // anchor would shift the whole chain into dates no "upcoming" query
    // ever finds. Siblings shift forward of the anchor, so a valid anchor
    // keeps them valid.
    const seriesDateStr = String(newDate || '').split('T')[0];
    if (!/^\d{4}-\d{2}-\d{2}$/.test(seriesDateStr) || seriesDateStr < etDateString()) {
      throw Object.assign(new Error('Reschedule target date is invalid or in the past'), {
        statusCode: 400,
        isOperational: true,
        code: 'INVALID_DATE',
      });
    }
    // Same non-admin blackout commit guard as reschedule() — see there.
    if (initiatedBy !== 'admin') {
      const { isBlackoutDate } = require('./scheduling/blackout-dates');
      if (await isBlackoutDate(seriesDateStr)) {
        throw Object.assign(new Error('That day is no longer available'), {
          statusCode: 409,
          isOperational: true,
          code: 'SLOT_TAKEN',
        });
      }
    }
    // A seasonal (Feb–Oct) series must not re-anchor into the winter gap: the
    // anchor would sit in Nov–Jan while the walk resumes in February,
    // displacing the October visit (codex r7 P1 — the public pull-forward
    // route reaches this method). Operators may still override — an
    // off-season anchor is an office decision everywhere else in this lane.
    if (initiatedBy !== 'admin' && parent.recurring_pattern === SEASONAL_FEB_OCT) {
      const month = Number(seriesDateStr.slice(5, 7));
      if (month < 2 || month > 10) {
        throw Object.assign(new Error('This seasonal program runs February through October — winter dates are not available for this series. Contact the office if you need an exception.'), {
          statusCode: 409,
          isOperational: true,
          code: 'OFF_SEASON',
        });
      }
    }
    // A lawn round series keeps its anchor inside the anchor visit's own
    // round: every later visit is placed from the anchor's offset, one per
    // round, so an anchor in another round would push the whole series.
    if (initiatedBy !== 'admin' && leavesOwnRound(parent.recurring_pattern, service.scheduled_date, seriesDateStr)) {
      throw Object.assign(new Error(OUT_OF_ROUND_MESSAGE), {
        statusCode: 409,
        isOperational: true,
        code: 'OUT_OF_ROUND',
      });
    }
    // An explicit clear of both bounds lands the anchor windowless — no slot
    // to have elapsed; the stored window is abandoned, not carried (codex
    // r10 P2).
    if (options.clearAnchorWindow !== true
      && sameDayWindowElapsed(seriesDateStr, win.end || service.window_end || win.start || service.window_start)) {
      throw Object.assign(new Error('That window has already passed today'), {
        statusCode: 409,
        isOperational: true,
        code: 'SLOT_TAKEN',
      });
    }
    // (After every pre-transaction validation above: a replay answers only a
    // request the move itself would accept.)
    // operation_key dedupes the INITIATING action: a retried request (timeout,
    // double tap, an agent re-running its tool) returns the committed result
    // instead of shifting the series a second time. The series_moves id it
    // carries is the idempotency key for every downstream effect. Callers
    // that mint no key get the action's natural identity — this anchor,
    // from its current date, to the target — so two concurrent identical
    // submissions still serialize on the partial unique index (the loser
    // replays the winner), while a later genuine move back to the same date
    // (the anchor then sits elsewhere) is a different action.
    const opKey = seriesOperationKey(serviceId, newDate, newWindow, options);
    const operationKey = opKey.key;
    const observedPrior = { row: null };
    {
      const prior = await findPriorSeriesMove(db, serviceId, opKey, service, newDate, options.expectAnchor || null, observedPrior);
      if (prior) {
        await replaySeriesMoveCleanup(prior);
        return replaySeriesMoveWithQuality(prior, newDate, serviceId, options);
      }
    }
    const {
      isMonthBasedPattern, seriesSkipWeekends, opts, deltaDays, cadenceSlotDate, projectOccurrenceDate, assertClosedDaysUnchanged,
    } = await makeSeriesProjector({
      service,
      parent,
      newDate,
      seriesDateStr,
      closedDays: await loadSeriesClosedDays(db, { initiatedBy, deferred: deferFuturePlacement }),
      techWorkDaysById: await loadSeriesTechWorkDaysForParent(db, { initiatedBy, service, parent, parentId }),
    });
    // The call-created follow-ups this move shifts — planned before the
    // locks (their destination days join rung 1) and handed to the shift
    // as the locked set.
    let followUpPlan = [];
    // Carried partners' own pending call follow-ups (GATE_SERIES_MOVE_CARRIES_VISIT),
    // planned with the anchor's: [{ partnerId, fromDate, toDate, plan }].
    let partnerFollowUpPlans = [];

    // Live lifecycle states (en_route, on_site) and intentional drop-offs
    // (skipped) must NOT be steamrolled back to 'confirmed' by a series
    // shift — only pending + confirmed are safe to update. BUT we still
    // need to count them for cadence math: if a quarterly series has a
    // skipped occurrence between two confirmed ones, the next confirmed
    // sibling should land at the +2-quarter mark, not +1, otherwise the
    // recomputed date collides with the skipped one. So we fetch ALL
    // non-terminal siblings, index by their position in the ordered
    // list, and only UPDATE/audit the reschedulable ones.
    const TERMINAL = ['completed', 'cancelled'];
    const RESCHEDULABLE = RESCHEDULABLE_STATUSES;

    // Non-anchor siblings whose tracker lifecycle was rewound inside the
    // trx — they get the shared post-commit cleanup after commit. The
    // anchor's own rewind is tracked separately (same trx-fresh decision).
    const rewoundSiblings = [];
    let anchorRewound = false;
    let rewoundAnchorRow = null;
    let seriesMoveId = null;
    let committedResult = null;
    let skippedCount = 0;
    const moveRows = [];
    // Grouped-visit partners this move carried to the new stop
    // (GATE_SERIES_MOVE_CARRIES_VISIT) — recorded on the operation row and
    // synced by the effects pass like the call follow-ups.
    const carriedMembers = [];
    // Source/destination days of the call-booked follow-ups this move
    // shifted — outside the cadence set, and outside this trx's scope.
    const seriesFollowUpDates = [];
    const preservedOccurrences = [];
    const failedMoveFields = {
      operation_key: operationKey,
      request_key: opKey.requestKey,
      anchor_service_id: serviceId,
      parent_service_id: parentId,
      customer_id: service.customer_id,
      source_surface: options.sourceSurface || 'unspecified',
      initiated_by: initiatedBy,
      reason_code: reason,
      original_date: dateOnly(service.scheduled_date),
      new_date: seriesDateStr,
      delta_days: deltaDays,
      notify_requested: options.notifyRequested === true,
    };
    if (useArrivalWindows) {
      const arrivalRows = await db('scheduled_services')
        .whereRaw('(id = ? OR (recurring_parent_id = ? AND is_recurring = true))', [parentId, parentId])
        .where('customer_id', service.customer_id)
        .whereRaw('COALESCE(date_exception_cadence_date, scheduled_date) >= ?::date', [seriesPosition(service)])
        .whereNotIn('status', TERMINAL).select('id');
      await preloadServiceLocations(db, arrivalRows.map(row => row.id));
    }
    // Road times for the ANCHOR's landing hour (save road buy;
    // `options.roadSpender` is set by the admin routes only),
    // bought BEFORE the transaction. The later occurrences keep the cache.
    if (options.roadSpender && options.clearAnchorWindow !== true
      && (useArrivalWindows || options.placeInRoute === true)) {
      await require('./scheduling/save-road-buy').buyRoadsForVisitSave({
        spender: options.roadSpender, serviceId, check: useArrivalWindows,
        changes: { scheduled_date: seriesDateStr, ...(win.start ? { window_start: win.start } : {}),
          ...(win.end ? { window_end: win.end } : {}) },
        excludeServiceIds: (options.excludeServiceIds || []).map(String),
      });
    }
    const occurrencesRescheduled = await db.transaction(async (trx) => {
      // Same ORDERING CONTRACT as the single path (GH codex #4204 r5 P1): the
      // caller's guard takes customer/property/call locks, so it runs after
      // rung 1 and before this transaction's first row lock. Idempotent — the
      // rung-1 site fires it, and the no-projected-dates path falls through to
      // the call below, whichever comes first.
      let beforeMoveRan = false;
      let reviewedMaintenancePreflightRan = false;
      const preflightReviewedMaintenance = async () => {
        if (reviewedMaintenancePreflightRan
          || (!Array.isArray(options.expectOccurrenceIds) && !Array.isArray(options.expectOccurrences)
            && !Object.prototype.hasOwnProperty.call(options, 'expectConflictSnapshot'))
          || typeof options.beforeMove !== 'function') return;
        const result = await trx.raw(
          'SELECT pg_try_advisory_xact_lock(hashtext(?), hashtext(?::text)) AS locked',
          ['recurring-series-maintenance', String(parentId)],
        );
        if (result.rows[0]?.locked !== true) {
          throw Object.assign(new Error('This plan is being updated — reload and save again.'), {
            statusCode: 409,
            isOperational: true,
            code: 'VISIT_CHANGED_RETRY',
          });
        }
        reviewedMaintenancePreflightRan = true;
      };
      const runBeforeMove = async () => {
        if (beforeMoveRan) return;
        beforeMoveRan = true;
        if (typeof options.beforeMove === 'function') await options.beforeMove(trx);
      };
      const preservedFutureIds = new Set();
      // NOTE (lock order): the month-based parent's recurrence-anchor UPDATE
      // is deliberately NOT here. It is the series path's first ROW lock and
      // must be taken AFTER the date-wide advisory locks (rung 1) below —
      // acquiring it up front inverted the global order and deadlocked a
      // concurrent single reschedule that held a target-date advisory lock
      // while waiting to touch this same parent row. It now runs right after
      // acquireOccupancyLocks. The plain (unlocked) sibling SELECT that
      // follows is a read, takes no row lock, and can safely precede rung 1.

      // Cadence rows ONLY: booster-month extras share recurring_parent_id
      // but carry is_recurring=false and hold no recurrence index — sweeping
      // them would both move the boosters and push genuine children an
      // extra interval, destroying the configured booster schedule.
      // Siblings are selected and ordered by SERIES POSITION — a date
      // exception's cadence date, else its own date — never by the
      // deliberately exceptional date: a later occurrence pulled before the
      // anchor is still a later occurrence, and two rows never swap index
      // because one of them was moved across the other.
      const readSiblingsRaw = () => trx('scheduled_services')
        .whereRaw('(id = ? OR (recurring_parent_id = ? AND is_recurring = true))', [parentId, parentId])
        .where('customer_id', service.customer_id)
        .whereRaw('COALESCE(date_exception_cadence_date, scheduled_date) >= ?::date', [seriesPosition(service)])
        .whereNotIn('status', TERMINAL)
        .orderByRaw('COALESCE(date_exception_cadence_date, scheduled_date) asc, scheduled_date asc')
        .select(
          'id', 'status', 'scheduled_date', 'window_start', 'window_end', 'technician_id',
          // Locked membership recheck below (codex #3609 r26 P1) — read with
          // the authoritative sweep, never a second query.
          'visit_id', 'property_id',
          // the occurrence scope the reschedule_log rows freeze (Codex #5669 r1)
          'service_type', 'service_id',
          // Undo snapshot + exception handling (SERIES_MOVE_SNAPSHOT_COLUMNS).
          'route_order', 'time_window', 'window_display', 'track_token_expires_at', 'recurring_dispatch_due_date', 'updated_at',
          'date_exception', 'date_exception_source', 'date_exception_at', 'date_exception_cadence_date',
          // Quick Move customer-pick hand-off marker (customerPickEnd below).
          'customer_pick_by',
          // The size rule (datesMoveSeries) judges the anchor on this locked read, and an unmarked
          // first visit takes the plan's settings from it (planRootFor).
          'is_recurring', 'recurring_parent_id', ...PLAN_CADENCE_COLUMNS,
          // Feeds the duration-aware occupancy fallbacks below.
          'estimated_duration_minutes', 'auto_dispatch_locked', 'auto_dispatch_excluded', 'customer_confirmed',
          // Rewind evidence for needsLifecycleRewind below — a pending
          // sibling can still carry stale tracker stamps (or SMS guards)
          // from an aborted attempt that a partial reset left behind.
          'track_state', 'en_route_at', 'arrived_at', 'actual_start_time', 'check_in_time', 'completed_at',
          'track_sms_sent_at', 'arrival_sms_sent_at', ...require('./visit-hold').heldColumn(),
        );
      // GATE_VISIT_HOLD: a held sibling other than the anchor is counted for cadence but never moved.
      const readSiblings = async () => require('./visit-hold').markHeldSiblings(await readSiblingsRaw(), serviceId);
      // Read once UNLOCKED — only to learn the dates rung 1 must cover —
      // and again under the locks (below) for the rows the sweep writes.
      let siblings = await readSiblings();

      // Anchor race guard — ALL callers, and re-run on the locked read:
      // between the outer service read and this SELECT the anchor may have
      // completed/cancelled (absent — the terminal filter dropped it) or
      // been marked skipped (present, since 'skipped' is non-terminal for
      // cadence math, but a no-show drop that must NOT be revived to
      // confirmed). Either way the series must not shift: a terminal
      // anchor changing the customer's future cadence is wrong regardless
      // of who initiated the move. Throw, rolling back the trx (and
      // skipping the wasLive post-commit cleanup). A raced live→live
      // advance (en_route→on_site) or live→confirmed flip stays movable
      // under allowLive. Returns the anchor's index — cadence is anchored
      // at the dropped service's position so siblings before it (same-date
      // ties) don't pull index 0 away from it.
      const assertAnchorMovable = (list) => {
        const idx = list.findIndex((s) => String(s.id) === String(serviceId));
        const anchorRow = idx === -1 ? null : list[idx];
        const anchorStillMovable = !!anchorRow
          && (RESCHEDULABLE.has(anchorRow.status) || (wasLive && LIVE_OVERRIDE_STATUSES.has(anchorRow.status)));
        if (!anchorStillMovable) {
          throw Object.assign(new Error('Cannot reschedule — job transitioned to a non-reschedulable state concurrently'), {
            statusCode: 409,
          });
        }
        // The delta and the projector were built from the OUTER anchor read
        // (service.scheduled_date). An anchor that moved between that read
        // and this one makes both wrong — and the sibling fingerprint alone
        // cannot see it, because both trx reads already agree on the newer
        // date. Fence it here, for EVERY caller, pinned or not (codex r10
        // P1: a fully explicit window reads nothing and carried no pin).
        if (dateOnly(anchorRow.scheduled_date) !== dateOnly(service.scheduled_date)) {
          throw Object.assign(new Error('Cannot reschedule — appointment changed concurrently'), {
            statusCode: 409,
            isOperational: true,
            code: 'SLOT_TAKEN',
          });
        }
        return idx;
      };
      // Caller-supplied expected anchor state: the public route DECIDES
      // scope (single vs whole-series) from its own read of the anchor.
      // If the anchor's date/window moved between that read and this trx,
      // the pull-forward math behind the decision is stale — abort so the
      // caller re-reads and re-decides instead of shifting a series the
      // customer no longer qualified to shift. Judged on the LOCKED read.
      const assertAnchorPin = (anchorRow) => {
        const pin = options.expectAnchor || {};
        const hm = (t) => (t ? String(t).slice(0, 5) : null);
        const expDate = dateOnly(pin.scheduled_date);
        const has = (col) => Object.prototype.hasOwnProperty.call(pin, col);
        // Presence-based for the window: a pinned NULL start (windowless
        // anchor at planning time) must fail the fence if a window was
        // added meanwhile, exactly like a pinned start that changed.
        // Presence-based assignment pin: a technician-initiated move pins the
        // anchor to the technician whose request it is, judged on the LOCKED
        // read — a reassignment that landed after the caller's ownership
        // check refuses the series move like any other concurrent change.
        if ((expDate && dateOnly(anchorRow.scheduled_date) !== expDate)
          || (has('technician_id') && String(anchorRow.technician_id || '') !== String(pin.technician_id || ''))
          || (has('window_start') && hm(anchorRow.window_start) !== hm(pin.window_start))
          || (has('window_end') && hm(anchorRow.window_end) !== hm(pin.window_end))
          || (has('estimated_duration_minutes') && (anchorRow.estimated_duration_minutes ?? null) !== (pin.estimated_duration_minutes ?? null))) {
          throw Object.assign(new Error('Cannot reschedule — appointment changed concurrently'), {
            statusCode: 409,
            isOperational: true,
            code: 'SLOT_TAKEN',
          });
        }
        // The caller's scope decision, judged on the LOCKED anchor (see scopeChangedError). Gate-free on purpose: the
        // direct series callers (rain-out, the public page) run under their own gates.
        if (options.expectScope && (options.expectScope === 'series') !== datesMoveSeries(anchorRow, anchorRow.scheduled_date, newDate)) throw scopeChangedError();
      };
      const droppedIdx = assertAnchorMovable(siblings);
      const startIdx = droppedIdx;
      // What the sweep is about to write, as a comparable shape: identity,
      // position, technician and movability — the lock/projection inputs.
      // Window and tracker columns come fresh from the locked read.
      const seriesFingerprint = (list) => list.map((s) => [
        String(s.id),
        dateOnly(s.scheduled_date),
        // Property is part of the identity: the visit STOP LOCKS above are
        // keyed on it (property, else customer), so a property re-link
        // while this sweep waited means the locks guard the wrong stop —
        // abort like any other concurrent series change (codex #3609 r33).
        String(s.property_id || ''),
        String(s.technician_id || ''),
        s.date_exception === true ? 'x' : '-',
        s.date_exception_cadence_date ? dateOnly(s.date_exception_cadence_date) : '',
        (RESCHEDULABLE.has(s.status) || (wasLive && String(s.id) === String(serviceId))) ? 'm' : '-',
      ].join('|')).join(';');

      // The rows THIS sweep will move — conflict checks below exclude
      // exactly these (their dates are changing) and nothing else. Cadence
      // rows BEFORE the anchor stay put and must still register as
      // conflicts: pulling an Aug 4 weekly to Jul 21 shifts Aug 11 → Jul 28
      // right onto the untouched Jul 28 occurrence.
      const sweptIds = siblings
        .slice(startIdx)
        .filter((s) => RESCHEDULABLE.has(s.status) || (wasLive && String(s.id) === String(serviceId)))
        .map((s) => s.id);
      // GATE_SERIES_MOVE_CARRIES_VISIT: the live partners of every swept
      // occurrence's grouped visit (other rows of the same visit_id that this
      // sweep does not move). Read UNLOCKED here only to learn the tech-days
      // and stop keys the locks below must cover, and again under the locks
      // (fingerprinted) — the same read → lock → re-read idiom as the sweep.
      // Gate off / customer caller: nothing is read and nothing below runs.
      const carry = { byVisit: new Map(), partnerIds: [], lockedKeys: new Set() };
      const CARRY_PARTNER_COLUMNS = [
        'id', 'status', 'scheduled_date', 'window_start', 'window_end', 'technician_id', 'visit_id',
        'property_id', 'customer_id', 'is_recurring', 'estimated_duration_minutes', 'service_type', 'service_id',
        'route_order', 'time_window', 'window_display', 'track_token_expires_at', 'recurring_dispatch_due_date', 'updated_at',
        'date_exception', 'date_exception_source', 'date_exception_at', 'date_exception_cadence_date',
        'track_state', 'en_route_at', 'arrived_at', 'actual_start_time', 'check_in_time', 'completed_at',
        'track_sms_sent_at', 'arrival_sms_sent_at', 'recurring_parent_id', 'customer_confirmed', 'reservation_expires_at',
      ];
      const readCarryPartners = async (rows) => {
        const sweptSet = new Set(sweptIds.map(String));
        const visitIds = [...new Set(rows
          .filter((x) => sweptSet.has(String(x.id)) && x.visit_id)
          .map((x) => String(x.visit_id)))];
        if (!visitIds.length) return new Map();
        const { TERMINAL_ROW_STATUSES } = require('./visit-context/statuses');
        const partners = await trx('scheduled_services')
          .whereIn('visit_id', visitIds)
          .whereNotIn('id', sweptIds)
          // NULL-safe: a legacy member with no status is live and must ride
          // (or refuse) with the stop, never stay behind attached to it.
          .where((q) => q.whereNull('status').orWhereNotIn('status', TERMINAL_ROW_STATUSES))
          .orderBy('id')
          .select(...CARRY_PARTNER_COLUMNS);
        const byVisit = new Map();
        for (const partner of partners) {
          const key = String(partner.visit_id);
          if (!byVisit.has(key)) byVisit.set(key, []);
          byVisit.get(key).push(partner);
        }
        return byVisit;
      };
      const carryFingerprint = (byVisit) => [...byVisit.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([vid, rows]) => `${vid}:${rows.map((r) => [
          String(r.id), r.status, dateOnly(r.scheduled_date), hhmm(r.window_start) || '', hhmm(r.window_end) || '',
          String(r.technician_id || ''), String(r.property_id || ''), String(partnerSeriesRoot(r) || ''),
        ].join('|')).join(',')}`).join(';');
      const carryPartners0 = carriesVisit ? await readCarryPartners(siblings) : new Map();
      // Rows moved together with the sweep: probes must not count their old
      // slots (same-day window shifts) as occupancy. Same array as sweptIds
      // when nothing is carried, so a non-carrying move is untouched.
      let probeExcludeIds = sweptIds;

      // Travel gap (GATE_SLOT_TRAVEL_GAP): one pin for the whole sweep —
      // siblings of a series share the anchor's property.
      // Customer-facing series moves only (see reschedule()); undefined →
      // the legacy overlap probe, no coordinate read.
      const seriesTravel = options.travelGap === true ? await resolveStopCoords(trx, serviceId) : undefined;

      // Same-series same-DATE collisions are hard-blocked regardless of
      // tech/time (auto-dispatch candidate-slots does the same): a plan must
      // never get two of its own visits on one day. Project every date this
      // shift will write and probe the series rows that are NOT moving
      // (boosters, pre-anchor occurrences, skipped rows) — a hit aborts the
      // whole trx so the caller offers a different anchor slot instead.
      {
        const projectedDates = [];
        const projectedById = new Map();
        for (let i = startIdx; i < siblings.length; i++) {
          const sib = siblings[i];
          const oi = i - startIdx;
          if (!RESCHEDULABLE.has(sib.status) && !(wasLive && String(sib.id) === String(serviceId))) {
            // A skipped/live row is not written, but it still OWNS its
            // cadence position: reserve its slot so the slot map does not
            // depend on which rows happen to be movable — otherwise, under
            // weekend avoidance, a skipped Saturday never claims Monday and
            // the movable Sunday behind it collapses onto the same Monday
            // (codex r9 P1). Same rule the cadence-math comment above
            // states for counting.
            cadenceSlotDate(oi, sib);
            continue;
          }
          const projected = projectOccurrenceDate(oi, sib);
          projectedDates.push(projected);
          projectedById.set(String(sib.id), projected);
        }
        if (projectedDates.length) {
          // Date-wide occupancy locks for EVERY target date this sweep will
          // write, acquired UP FRONT in sorted order (acquireOccupancyLocks
          // dedups + sorts) — before any per-sibling tech lock in the loop
          // below and before the reads here. This serializes the series
          // against the single-visit path and the zone-null confirm on each
          // shared date (they all take date-occupancy first), and two
          // concurrent series moving overlapping date sets grab the shared
          // date locks in the same order, so neither the series-vs-single nor
          // the series-vs-series case can deadlock. See the ORDERING CONTRACT
          // in scheduling/occupancy.js.
          // The call-created follow-ups this move shifts (inside this trx,
          // below) land on days of their own — rung 1 must cover those too,
          // acquired HERE with the sibling dates (sorted, deduped by the
          // helper), never later behind a row lock (hook r20 P1).
          followUpPlan = await planCallFollowUpShift({
            conn: trx, parentServiceId: serviceId, fromDate: dateOnly(service.scheduled_date), toDate: seriesDateStr,
          });
          // A carried partner's follow-ups keep their spacing too, so their
          // destination days join rung 1 here as well.
          partnerFollowUpPlans = await planCarriedFollowUps(trx, carryPartners0, siblings, projectedById);
          const followUpDays = [...followUpPlan, ...partnerFollowUpPlans.flatMap((p) => p.plan)].map((k) => k.new_day);
          await acquireOccupancyLocks(trx, [...projectedDates, ...followUpDays]);
          // Reviewed Apply's callback takes customer-comms. Maintenance owns
          // that lock in the opposite order, so never wait for maintenance
          // after the callback: try it here while only occupancy is held.
          await preflightReviewedMaintenance();
          {
            // Fence every source holder and projected destination before
            // callback rows and before ANY technician row lock in the loop
            // below — for EVERY series move, not only a snapshot-guarded one.
            // The per-sibling dated eligibility check (assertAssignable-
            // SlotTechnician, technicians FOR SHARE) runs before that
            // sibling's own slot-reserve lock; tech-out's markTechOut takes
            // the tech-day fence FIRST and then the technician row FOR
            // UPDATE, so without these up-front fences the two orders
            // invert and one side deadlocks (pre-push auditor P1 on #4678).
            // Same-session re-acquisition of a fence later in the loop is a
            // no-op (xact advisory locks are reentrant). With a snapshot,
            // the locked fingerprint additionally catches assignments that
            // committed while these fences were awaited.
            const sweptSet = new Set(sweptIds.map(String));
            const techDays = [];
            for (let i = startIdx; i < siblings.length; i++) {
              const sib = siblings[i];
              if (!sweptSet.has(String(sib.id))) continue;
              const targetTech = String(sib.id) === String(serviceId)
                && Object.prototype.hasOwnProperty.call(options, 'technicianId')
                ? options.technicianId : sib.technician_id;
              techDays.push(
                { techId: sib.technician_id, date: dateOnly(sib.scheduled_date) },
                { techId: targetTech, date: projectOccurrenceDate(i - startIdx, sib) },
                // Unassigned work is a fixed capacity blocker for every route.
                { techId: null, date: projectOccurrenceDate(i - startIdx, sib) },
              );
              // Carried visit partners land on the occurrence's date: fence
              // their source and destination holders too, before any row lock.
              for (const partner of carryPartners0.get(String(sib.visit_id || '')) || []) {
                const dest = projectOccurrenceDate(i - startIdx, sib);
                const partnerTech = String(sib.id) === String(serviceId)
                  && Object.prototype.hasOwnProperty.call(options, 'technicianId')
                  ? options.technicianId : partner.technician_id;
                techDays.push(
                  { techId: partner.technician_id, date: dateOnly(partner.scheduled_date) },
                  { techId: partnerTech, date: dest },
                  { techId: null, date: dest },
                );
              }
            }
            await lockTechDays(trx, techDays);
          }
          await runBeforeMove();
          // Visit stop locks for EVERY swept occurrence, after the reviewed
          // maintenance/comms preflight — the same occupancy-first order the
          // single-row writers take (codex #3609 r31 P1 + uncapped audit):
          // the grouping writer (retired 2026-10-22) serialized on the stop
          // lock, never on the occupancy/maintenance locks, so a grouping racing
          // this sweep either committed (visible in the locked read below) or waits
          // behind these locks. Keys from the PRE-lock read, deduped +
          // SORTED (two overlapping sweeps acquire in one order); the
          // fingerprint below carries the property leg, so a key that
          // drifted while we waited aborts. Property-less rows are
          // included — explicit office groups fall back to the
          // customer-anchored stop key (stopBaseKey's own fallback).
          if (options.visitPolicy !== 'single' && sweptIds.length) {
            const vg = require('./visit-groups');
            const sweptSet = new Set(sweptIds.map(String));
            const keyList = siblings
              .filter((x) => sweptSet.has(String(x.id)))
              .map((r) => vg.stopBaseKey({ propertyId: r.property_id, customerId: service.customer_id, scheduledDate: r.scheduled_date }));
            // A carried visit is re-keyed to its new stop: BOTH stop locks, in
            // one sorted acquisition (the unit mover's retarget order).
            for (let i = startIdx; i < siblings.length; i++) {
              const r = siblings[i];
              if (!sweptSet.has(String(r.id)) || !carryPartners0.has(String(r.visit_id || ''))) continue;
              keyList.push(vg.stopBaseKey({ propertyId: r.property_id, customerId: service.customer_id, scheduledDate: projectOccurrenceDate(i - startIdx, r) }));
            }
            const keys = [...new Set(keyList)].sort();
            keys.forEach((k) => carry.lockedKeys.add(k));
            for (const vgKey of keys) {
              // Ordinary series moves own stop before maintenance. Reviewed
              // moves already own maintenance, so waiting here would invert
              // that order when their destination dates do not overlap.
              const lockSql = reviewedMaintenancePreflightRan
                ? 'SELECT pg_try_advisory_xact_lock(hashtext(?), hashtext(?::text)) AS locked'
                : 'SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?::text))';
              const result = await trx.raw(lockSql, ['visit.stop', vgKey]);
              if (reviewedMaintenancePreflightRan && result.rows[0]?.locked !== true) {
                throw Object.assign(new Error('This visit is being updated — reload and save again.'), {
                  statusCode: 409, isOperational: true, code: 'VISIT_CHANGED_RETRY',
                });
              }
            }
          }
          // Acquire the per-parent recurring-series maintenance lock; reviewed
          // Apply already owns it from the nonblocking preflight above, so
          // this is reentrant. Byte-identical key to admin-schedule's
          // acquireRecurringSeriesMaintenanceLock (a service cannot import
          // a route file): it serializes this sweep against the completion
          // auto-extend, the series cancel and the plan-length reconcile,
          // which all read-then-write this series. Without it an extension
          // racing the sibling read computes from the OLD cadence and
          // inserts a child after the snapshot; the sweep then commits its
          // known siblings while the new child sits on the old cadence
          // (codex r8 P1).
          await trx.raw(
            'SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?::text))',
            ['recurring-series-maintenance', String(parentId)],
          );
          // Carried partners' OWN plans too (GATE_SERIES_MOVE_CARRIES_VISIT):
          // a partner landing on a new day must not race that plan's
          // completion top-up inserting the same day (the plan-day block in
          // carryVisitPartners reads under it). NONBLOCKING: this sweep
          // already holds stop locks, and that plan's maintenance writer
          // takes maintenance first and may then wait on a stop lock, so
          // waiting here could deadlock. A busy plan is a retryable 409 (the
          // reviewed-move preflight's rule).
          await tryLockPartnerPlans(trx, carryPartners0, parentId);
          if (deferFuturePlacement) {
            // The reminder sender holds this same fence through SMS/email
            // delivery. Take it before the freeze read and every row write:
            // a sender already in flight finishes first and freezes its slot;
            // a later sender re-reads our committed, pre-closed reminder.
            await require('../utils/customer-comms-lock').lockCustomerComms(trx, service.customer_id);
          }
          // The authoritative sibling read runs UNDER both locks; the
          // pre-lock read only named the dates rung 1 had to cover. What
          // the sweep writes must be what it locked and projected for: a
          // series that changed meanwhile (a row added, removed or moved,
          // a row's movability flipped) needs new lock keys and a fresh
          // projection — abort with a retryable 409 rather than sweep a
          // stale picture. Read → lock → re-read, the ORDERING CONTRACT's
          // idiom for keys that are only known from a read.
          const locked = await readSiblings();
          if (seriesFingerprint(locked) !== seriesFingerprint(siblings)) {
            throw Object.assign(new Error('Cannot reschedule — the recurring plan changed concurrently; reload and try again'), {
              statusCode: 409,
              isOperational: true,
              code: 'SERIES_CHANGED',
            });
          }
          siblings = locked;
          // The carried visit partners, re-read under the same locks: a
          // partner added, removed, moved or reassigned while the sweep
          // waited needs new fences — abort retryably, never move a stale
          // picture of the visit.
          const carryPartnersLocked = carriesVisit ? await readCarryPartners(siblings) : new Map();
          if (carryFingerprint(carryPartnersLocked) !== carryFingerprint(carryPartners0)) {
            throw Object.assign(new Error('Cannot reschedule — a grouped service on this plan changed concurrently; reload and try again'), {
              statusCode: 409,
              isOperational: true,
              code: 'SERIES_CHANGED',
            });
          }
          if (deferFuturePlacement) {
            const future = siblings.filter((row) => String(row.id) !== String(serviceId));
            let freeze;
            try {
              freeze = await trx.transaction(async (sp) => {
                const result = await require('./auto-dispatch/route-tiers').loadReminderFreeze(sp, future.map((row) => row.id), new Date());
                if (result.failed) throw new Error('Future reminder state unreadable');
                return result;
              });
            } catch (_err) {
              freeze = { failed: true }; // preserve future commitments; the selected visit can still move
            }
            for (const row of future) {
              // Dispatch consumes pending/confirmed only. An existing
              // reschedule hold stays an exception for staff to review.
              if (!['pending', 'confirmed'].includes(row.status)
                || row.auto_dispatch_locked || row.auto_dispatch_excluded || row.customer_confirmed
                || freeze.failed || freeze.frozen.has(row.id)) preservedFutureIds.add(String(row.id));
            }
          }
          // Membership recheck from the LOCKED sweep (codex #3609 r26 P1):
          // an anchor that was ungrouped at the unlocked read can have been
          // attached by a grouping write (retired 2026-10-22) since — a series sweep would move
          // the anchor and its cadence alone while the committed join's
          // sibling stays behind, and the post-commit seam would then detach
          // the anchor. A grouped anchor here gets the same refusal the
          // up-front unit check gives, under the visit's own stop lock (raw
          // advisory lock + count — the sweep's read already carries
          // visit_id/property_id). Explicit single-row member moves
          // (visitPolicy 'single') keep their own contract.
          if (options.visitPolicy !== 'single') {
            // EVERY swept occurrence is membership-checked, not only the
            // anchor (codex #3609 r31 P1): a later cadence occurrence in a
            // two-service visit would otherwise be moved directly by the
            // series loop, stranding its grouped sibling (or, frozen,
            // leaving issued artifacts describing the old stop). The
            // LOCKED sweep read above ran UNDER the stop locks (acquired
            // right after rung 1, before the maintenance lock) and carries
            // visit_id, so it IS the authoritative membership snapshot — a
            // grouping racing this sweep either committed before the locks
            // (visible here) or waits behind them, and the property-aware
            // fingerprint aborted any stop-key drift.
            const vg = require('./visit-groups');
            const sweptSet = new Set(sweptIds.map(String));
            const visitIds = [...new Set(siblings
              .filter((x) => sweptSet.has(String(x.id)) && x.visit_id)
              .map((x) => String(x.visit_id)))];
            for (const vid of visitIds) {
              // Carrying counts a legacy NULL-status member as live (it must
              // ride or refuse with the stop); gate off keeps the old count.
              const liveRes = await trx.raw(carriesVisit
                ? "SELECT count(*)::int AS n FROM scheduled_services WHERE visit_id = ? AND (status IS NULL OR status NOT IN ('completed','cancelled','skipped','no_show'))"
                : "SELECT count(*)::int AS n FROM scheduled_services WHERE visit_id = ? AND status NOT IN ('completed','cancelled','skipped','no_show')",
              [vid]);
              const grouped = Number(liveRes?.rows?.[0]?.n || 0) >= 2;
              const preserveCommitment = deferFuturePlacement && String(siblings[droppedIdx]?.visit_id) !== vid;
              if (grouped && !preserveCommitment && !carriesVisit) {
                throw Object.assign(new Error('This series includes a service grouped with another at the same stop — move that stop from the schedule (this visit only), or separate the services first.'), { statusCode: 409, code: 'VISIT_SERIES_MOVE_UNSUPPORTED', isOperational: true });
              }
              // A frozen lone-member visit is just as unmovable by the
              // sweep: its seam preserves membership and the issued
              // artifacts would keep describing the old stop.
              const verdict = await vg.frozenVisitVerdict(trx, vid);
              if (preserveCommitment && (grouped || verdict.frozen)) {
                siblings.filter((r) => String(r.visit_id) === vid).forEach((r) => preservedFutureIds.add(String(r.id)));
              }
              if (verdict.frozen && !preserveCommitment) {
                throw Object.assign(new Error('This series includes a service on a visit with an issued link, records or a payment in progress — finish that visit, or contact the office to move it.'), { statusCode: 409, code: 'VISIT_SERIES_MOVE_UNSUPPORTED', isOperational: true, reason: verdict.reason });
              }
              // A preserved commitment stays put (customer self-serve only,
              // which never carries — explicit so a preserved visit is never
              // checked, fenced or excluded from the probes as a carry).
              if (carriesVisit && grouped && !preserveCommitment) {
                // The visit moves WITH this occurrence (owner ruling
                // 2026-10-01); frozen visits were refused above.
                const sweptInVisit = siblings.filter((x) => sweptSet.has(String(x.id)) && String(x.visit_id) === vid);
                const partners = carryPartnersLocked.get(vid) || [];
                const visitRow = await trx('service_visits').where({ id: vid }).first();
                assertPartnersCanRide({ sweptInVisit, partners, visit: visitRow, customerId: service.customer_id, allowLive: options.allowLive === true, vg });
                carry.byVisit.set(vid, { visit: visitRow, partners, occurrenceId: String(sweptInVisit[0].id) });
                carry.partnerIds.push(...partners.map((x) => String(x.id)));
              }
            }
          }
          for (let i = sweptIds.length - 1; i >= 0; i--) {
            if (preservedFutureIds.has(String(sweptIds[i]))) sweptIds.splice(i, 1);
          }
          if (carry.partnerIds.length) probeExcludeIds = [...sweptIds, ...carry.partnerIds];
          assertAnchorMovable(siblings);
          assertAnchorPin(siblings[droppedIdx]);
          assertSeriesWriteSetOwnedBy(options.expectAnchor, [
            ...siblings.filter((x) => sweptIds.some((id) => String(id) === String(x.id))),
            ...[...carry.byVisit.values()].flatMap((entry) => entry.partners || []),
          ], options.movesWholePlan);
          // The acknowledged set: a surface confirmed exactly the previewed
          // occurrences — the locked sweep must be that same set (ids, not a
          // count: a cancel plus an auto-extend keeps the count while moving
          // a visit nobody confirmed — codex r18/r19 P2).
          if (Array.isArray(options.expectOccurrenceIds)) {
            const want = new Set(options.expectOccurrenceIds.map(String));
            const have = new Set(sweptIds.map(String));
            const same = want.size === have.size && [...want].every((id) => have.has(id));
            if (!same) {
              throw Object.assign(new Error(`Cannot reschedule — the recurring plan changed since it was previewed (${have.size} visit(s) would move, ${want.size} were confirmed, or different ones); reload and confirm again`), {
                statusCode: 409,
                isOperational: true,
                code: 'SERIES_CHANGED',
              });
            }
          }
          // The projector was built from the parent's recurrence config
          // read BEFORE the lock; a cadence edit (update-details holds this
          // same lock) that committed while this move waited is invisible
          // to the sibling fingerprint. Re-read the config under the lock
          // and abort the same way when it moved — the projection (and the
          // dates locked for it) belong to the old cadence (codex r9 P1).
          // An unmarked first visit takes its settings from the moved visit's LOCKED row, as the outer read did.
          const lockedRoot = await trx('scheduled_services').where({ id: parentId }).first('id', 'is_recurring', ...PLAN_CADENCE_COLUMNS);
          const lockedParent = planRootFor(lockedRoot, siblings[droppedIdx]);
          const cadenceConfig = (row) => PLAN_CADENCE_COLUMNS
            .map((col) => String(row?.[col] ?? '')).join('|');
          // The projector also honored the customer's LIVE weekday preference
          // (customerPrefersNoWeekends) — re-judged here as well: a preference
          // set or cleared while this move waited must not commit weekend
          // siblings (or needlessly shifted ones) from the stale verdict
          // (codex r12 P2).
          // The preference row is read FOR SHARE inside THIS trx: property.js
          // writes preferred_day under no advisory lock, so only a row lock
          // held through commit keeps the verdict the projection used from
          // changing underneath it (codex r13 P2). A missing row locks
          // nothing (no preference → weekends allowed, as projected).
          // …and the customer-scoped preference advisory lock the writer
          // (routes/property.js) holds around its read-then-upsert, so a
          // FIRST preference row — which a FOR SHARE read cannot lock — is
          // serialized too (codex r16 P2). Taken after the maintenance lock;
          // the writer holds nothing this transaction needs.
          await trx.raw(
            'SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?::text))',
            ['property-preferences', String(service.customer_id)],
          );
          const lockedPreference = await trx('property_preferences')
            .where({ customer_id: service.customer_id })
            .forShare()
            .first('preferred_day');
          const lockedSkipWeekends = !!(lockedParent && lockedParent.skip_weekends)
            || preferenceRowBlocksWeekends(lockedPreference);
          if (!lockedParent || cadenceConfig(lockedParent) !== cadenceConfig(parent) || lockedSkipWeekends !== seriesSkipWeekends) {
            throw Object.assign(new Error('Cannot reschedule — the recurring plan changed concurrently; reload and try again'), {
              statusCode: 409,
              isOperational: true,
              code: 'SERIES_CHANGED',
            });
          }
          // …and the closed days the projector moved re-dated visits off
          // (staff moves), read BEFORE the
          // locks: a day closed while this move waited refuses it the same
          // way (makeSeriesProjector assertClosedDaysUnchanged).
          await assertClosedDaysUnchanged(trx);

          const seriesClash = await trx('scheduled_services')
            .whereRaw('(id = ? OR recurring_parent_id = ?)', [parentId, parentId])
            .whereNotIn('id', sweptIds)
            .whereNotIn('status', TERMINAL)
            .whereIn('scheduled_date', deferFuturePlacement ? [seriesDateStr] : projectedDates)
            .first('id');
          if (seriesClash) {
            throw Object.assign(new Error('That date lands on another visit in this plan — pick a different time'), {
              statusCode: 409,
              isOperational: true,
              code: 'SLOT_TAKEN',
            });
          }
          // Owner blackout days for NON-admin shifts cover every projected
          // date, not just the anchor — a re-anchored sibling must not land
          // on a day off either. Sorted probe range, fail-open helper; a
          // hit aborts so the customer picks a different anchor slot.
          if (initiatedBy !== 'admin') {
            const { getBlackoutDates } = require('./scheduling/blackout-dates');
            const sorted = (deferFuturePlacement ? [seriesDateStr] : [...projectedDates]).sort();
            // On THIS transaction's connection: the sweep already holds its
            // scheduling locks here, and a second pool checkout under load
            // would wait on an exhausted pool with them held (codex r18 P1).
            const blackout = await getBlackoutDates(sorted[0], sorted[sorted.length - 1], trx);
            if (sorted.some((d) => blackout.has(d))) {
              throw Object.assign(new Error('That schedule would land a visit on an unavailable day — pick a different time'), {
                statusCode: 409,
                isOperational: true,
                code: 'SLOT_TAKEN',
              });
            }
          }
        }
      }

      const pinnedConflictRows = new Map();
      const needsReviewedOccurrences = Array.isArray(options.expectOccurrences)
        || Object.prototype.hasOwnProperty.call(options, 'expectConflictSnapshot');
      const actualReviewedOccurrences = [];
      if (needsReviewedOccurrences) {
        for (let i = startIdx; i < siblings.length; i++) {
          const row = siblings[i];
          if (!sweptIds.includes(String(row.id))) continue;
          const occurrenceIndex = i - startIdx;
          const isAnchor = String(row.id) === String(serviceId);
          const date = projectOccurrenceDate(occurrenceIndex, row);
          const occurrenceWindow = isAnchor ? win : {};
          const disclosed = reviewedOccurrence(
            row, date, occurrenceWindow, options,
            isAnchor && options.clearAnchorWindow === true,
          );
          if (!isAnchor && disclosed.to_start && options.overlapAdvisory !== true) {
            const clash = await findConflictingVisits({
              db: trx,
              date,
              windowStart: disclosed.to_start,
              windowEnd: occupancyProbeEnd(disclosed.to_start, disclosed.to_end, row.estimated_duration_minutes),
              excludeServiceIds: probeExcludeIds,
              excludeStatuses: [...NOT_A_ROUTE_STOP_STATUSES, 'completed'],
              travel: seriesTravel,
              // Same route the sweep's own probe judges below (a follower keeps
              // its own technician), so this disclosure and the write agree on
              // which occurrences clash and park windowless.
              technicianId: row.technician_id || null,
            });
            if (clash.length && !siblingClashWithinHorizon(date) && clash.every(isSeededPlaceholderRow)) {
              disclosed.to_start = null;
              disclosed.to_end = null;
            }
          }
          actualReviewedOccurrences.push(disclosed);
        }
        actualReviewedOccurrences.sort((a, b) => a.id.localeCompare(b.id));
        if (Array.isArray(options.expectOccurrences)
          && !reviewedOccurrencesMatch(actualReviewedOccurrences, options.expectOccurrences)) {
          throw Object.assign(new Error('The recurring dates or windows changed. Refresh the proposal.'), { statusCode: 409, code: 'SERIES_CHANGED' });
        }
      }
      await preflightReviewedMaintenance();
      await runBeforeMove();
      if (Object.prototype.hasOwnProperty.call(options, 'expectConflictSnapshot')) {
        const actualSnapshot = [];
        for (const occurrence of actualReviewedOccurrences) {
          if (!occurrence.to_start) continue;
          const row = siblings.find((candidate) => String(candidate.id) === occurrence.id);
          const windowEnd = occupancyProbeEnd(
            occurrence.to_start, occurrence.to_end, row?.estimated_duration_minutes,
          );
          const technicianId = occurrence.id === String(serviceId)
            && Object.prototype.hasOwnProperty.call(options, 'technicianId')
            ? options.technicianId : row?.technician_id;
          const probe = await probeMoveConflicts({
            conn: trx,
            target: {
              id: occurrence.id,
              date: occurrence.to_date,
              windowStart: occurrence.to_start,
              windowEnd,
              technicianId,
              changes: {
                scheduled_date: occurrence.to_date,
                window_start: occurrence.to_start,
                window_end: occurrence.to_end,
                technician_id: technicianId || null,
              },
            },
            excludeServiceIds: probeExcludeIds,
            options,
            travel: seriesTravel,
          });
          pinnedConflictRows.set(occurrence.id, probe.rows);
          actualSnapshot.push(...probe.snapshot);
        }
        assertConflictSnapshot(actualSnapshot, options);
      }
      // The call/proposal guard runs on the locked series before its first write.
      if (typeof options.moveGuard === 'function') {
        const guardedService = await trx('scheduled_services').where({ id: serviceId }).forUpdate().first();
        // What THIS move does to the next plan visit, from the decisions it
        // has already made under its locks (preservedFutureIds, the memoized
        // projection): the first later movable visit, the date it is on, and
        // the date the loop below writes on it (null = kept in place). A
        // guard that pins a date a page named reads this, never a second
        // read of its own, so the guard and the write cannot differ.
        let nextVisit = null;
        for (let i = startIdx + 1; i < siblings.length && !nextVisit; i++) {
          const sib = siblings[i];
          if (!RESCHEDULABLE.has(sib.status)) continue;
          nextVisit = {
            id: sib.id,
            currentDate: dateOnly(sib.scheduled_date),
            newDate: preservedFutureIds.has(String(sib.id)) ? null : dateOnly(projectOccurrenceDate(i - startIdx, sib)),
          };
        }
        await options.moveGuard({ trx, technicianId: siblings[droppedIdx].technician_id, service: guardedService, nextVisit });
      }
      await assertAutomatedVisitMovesAllowed(trx, buildSeriesChokepointRequests(siblings, startIdx, preservedFutureIds, projectOccurrenceDate, newWindow), { initiatedBy });
      if (isMonthBasedPattern) {
        await trx('scheduled_services').where({ id: parentId }).update({ recurring_nth: opts.nth, recurring_weekday: opts.weekday, updated_at: trx.fn.now() });
      }
      // Lawn rounds: the moved visit's date now places every later visit (its
      // offset in its round and its weekday). The parent's own date is history,
      // so the anchor is stored beside it; a later top-up or extension reads it
      // (admin-schedule seriesRoundAnchor) and lands where this move put the
      // later visits.
      if (parent.recurring_pattern === LAWN_ROUNDS_9) {
        const anchorCols = await trx('scheduled_services').columnInfo();
        if (anchorCols.recurring_round_anchor_date) {
          await trx('scheduled_services').where({ id: parentId }).update({
            recurring_round_anchor_date: dateOnly(newDate),
            updated_at: trx.fn.now(),
          });
        }
      }
      // GATE_SERIES_MOVE_CARRIES_VISIT — carry one occurrence's grouped-visit
      // partners to the occurrence's NEW stop, inside THIS transaction (so a
      // member can never commit while its partner did not), then re-key the
      // visit under the stop locks already held for the old and new keys.
      // Every partner write mirrors what this sweep does for its own rows and
      // reuses the same helpers: save-time tech eligibility, the slot-reserve
      // lock, the shared occupancy probe (advisory on staff surfaces, the
      // beyond-horizon placeholder rule otherwise), the lifecycle rewind, the
      // route_order clear, the dispatch-due rebase, the one-off date
      // exception stamp (dateExceptionStamp — the partner series' cadence
      // anchors stay put) and a CAS pinned to the row as it was read. The
      // partner's window follows the unit mover's own planner
      // (planMemberTargets: shifted by the anchor's start delta, otherwise
      // kept). No message is sent here: the series notice, decided once for
      // the whole move, covers the visit; the effects pass handles the
      // partner's reminder row like an occurrence's (carriedVisitMembers).
      // A carried partner's landing window against the shared occupancy probe:
      // advisory surfaces commit the clash and ride the operation's
      // overlapDates card, as a swept row does; other callers abort the
      // whole move (all-or-none). A partner is never parked windowless: the
      // beyond-horizon placeholder carve-out is a series-cadence rule, and a
      // partner is another plan's row.
      // The arrival-window route check must see a carried stop as ONE grouped
      // stop (as the unit mover's): its members stay visible to that check
      // even though the occupancy probe hides them, so the check declines to
      // certify the partial group and the move raises its route-review
      // warning. undefined (the shared list) for any row not carrying.
      const arrivalExcludeFor = (row) => {
        const entry = carry.byVisit.get(String(row.visit_id || ''));
        if (!entry) return undefined;
        const members = new Set([String(entry.occurrenceId), ...entry.partners.map((p) => String(p.id))]);
        return probeExcludeIds.filter((id) => !members.has(String(id)));
      };
      const probePartnerSlot = async (partner, pUpdate, keptTech, dateStr) => {
        const occEnd = occupancyProbeEnd(
          pUpdate.window_start,
          pUpdate.window_end,
          process.env.REBOOKER_NULL_END_OCCUPANCY === 'off' ? null : partner.estimated_duration_minutes,
        );
        const clash = (await probeMoveConflicts({
          conn: trx,
          target: { id: partner.id, date: dateStr, windowStart: pUpdate.window_start, windowEnd: occEnd, technicianId: keptTech, changes: pUpdate },
          excludeServiceIds: probeExcludeIds,
          arrivalExcludeServiceIds: arrivalExcludeFor(partner),
          options,
          travel: seriesTravel,
        })).rows;
        if (!clash.length) return;
        if (clash[0].warning) arrivalWarnings.set(dateStr, clash[0].warning);
        if (!overlapAdvisory) {
          throw Object.assign(new Error('That window conflicts with another job on the technician\'s route'), {
            statusCode: 409,
            isOperational: true,
            code: 'SLOT_TAKEN',
            memberId: partner.id,
          });
        }
        overlapWarnDates.add(dateStr);
      };
      // Before a carried partner's write: its OWN plan must not get two visits
      // on one day (the sweep's seriesClash block, under the date-occupancy
      // lock and the partner plan's maintenance lock, both already held),
      // save-time tech eligibility, and the slot-reserve lock — what a swept
      // row takes too.
      const fencePartner = async ({ partner, pUpdate, dateStr, partnerDateChanges, techChanges, keptTech, shiftLive, tapped }) => {
        // A partner shifted earlier than the anchor can land in a window that
        // has already passed today even when the anchor's has not: the
        // shared rule every mover applies (the anchor's check above), and the
        // whole move rolls back.
        if (pUpdate.window_start && sameDayWindowElapsed(dateStr, pUpdate.window_end || pUpdate.window_start)) {
          throw Object.assign(new Error('That window has already passed today for a grouped service at this stop'), {
            statusCode: 409,
            isOperational: true,
            code: 'SLOT_TAKEN',
            memberId: partner.id,
          });
        }
        if (partnerDateChanges) await assertPartnerPlanDayFree(trx, partner, dateStr, [...sweptIds, ...carry.partnerIds]);
        if (partnerDateChanges || techChanges) await assertAssignableSlotTechnician(keptTech, trx, dateStr, { initiatedBy, warnings: offDayWarnings, landed: { ...partner, ...pUpdate } });
        await assertSeriesRowInsideShift(trx, { live: shiftLive, tapped, row: partner, update: pUpdate, dateStr, dayChanges: partnerDateChanges, initiatedBy, warnings: offDayWarnings });
        if (keptTech) {
          await trx.raw(
            'SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?::text))',
            ['slot-reserve', `${keptTech}:${dateStr}`],
          );
        }
      };
      // Everything recorded for a carried partner once its row is written:
      // status history, the post-commit cleanup entry (with the LANDED
      // status — a live partner went back to 'confirmed' — and the
      // technician it was pinned to), the operation row (partner: true —
      // never counted as this series' cadence, exception or movable rows),
      // and the result's carriedVisitMembers.
      const recordCarriedPartner = async ({ partner, pUpdate, updatedPartnerRows, partnerRewound, sib, date }) => {
        if (pUpdate.status !== partner.status) {
          await trx('job_status_history').insert({
            job_id: partner.id,
            from_status: partner.status,
            to_status: pUpdate.status,
            transitioned_by: null,
          });
        }
        if (partnerRewound) rewoundSiblings.push({ ...partner, status: pUpdate.status, customer_id: service.customer_id });
        const carriedRef = { visitId: String(sib.visit_id), forOccurrenceId: String(sib.id) };
        moveRows.push({
          id: partner.id,
          anchor: false,
          partner: true,
          // the scope its reschedule_log row freezes (locked read; a move never changes it)
          scope: { service_type: partner.service_type, service_id: partner.service_id, property_id: partner.property_id, technician_id: partner.technician_id },
          ...carriedRef,
          exception: false,
          before: snapshotRow(partner),
          after: snapshotRow({ ...partner, ...pUpdate, ...(updatedPartnerRows?.[0] || {}) }),
        });
        carriedMembers.push({
          id: partner.id,
          ...carriedRef,
          date,
          windowStart: pUpdate.window_start || null,
          windowEnd: pUpdate.window_end || null,
        });
      };
      const carryVisitPartners = async (sib, date, updateData, { isAnchor, anchorTechChanges, sibRewound, shiftLive }) => {
        const entry = carry.byVisit.get(String(sib.visit_id || ''));
        if (!entry) return;
        const vg = require('./visit-groups');
        const dateStr = String(date).split('T')[0];
        const planned = planCarriedTargets(vg, sib, entry, updateData, dateStr);
        const techOverride = isAnchor && anchorTechChanges ? (options.technicianId || null) : undefined;
        let anyLivePartner = false;
        const dateChanged = dateOnly(entry.visit ? entry.visit.scheduled_date : sib.scheduled_date) !== dateStr;
        for (const partner of entry.partners) {
          const plan = planPartnerUpdate({
            partner, date, dateStr, initiatedBy, techOverride, now: trx.fn.now(),
            target: planned.find((t) => String(t.id) === String(partner.id)),
          });
          if (!plan) continue;
          const { pUpdate, partnerDateChanges, techChanges, keptTech, liveStatus, partnerRewound } = plan;
          anyLivePartner = anyLivePartner || liveStatus;
          await fencePartner({ partner, pUpdate, dateStr, partnerDateChanges, techChanges, keptTech, shiftLive, tapped: isAnchor });
          pUpdate.track_token_expires_at = scheduledServiceTrackTokenExpiry(trx, date, pUpdate.window_end);
          Object.assign(pUpdate, moveIntentColumns(trx, options, { series: true, assessment: await customerMoveAssessment(trx, options, partner) }));
          if (pUpdate.window_start) await probePartnerSlot(partner, pUpdate, keptTech, dateStr);
          const awaitingPlacement = applyPartnerPlacementPatch(partner, pUpdate);
          // A carried partner that lands on another day and carries a limited area add-on is judged for that day, as the
          // single-row move is (area-addon-limits assertMovedVisitLimitsOpen; the row is read there, so every key it needs
          // is present). A partner with no limited add-on costs one row read and one add-on row read.
          if (partnerDateChanges) {
            await require('./area-addon-limits').assertMovedVisitLimitsOpen(trx, { visitId: partner.id, scheduledDate: dateStr, staff: initiatedBy === 'admin' });
          }
          const updatedPartnerRows = await writePartnerCas(trx, partner, pUpdate, shiftLive);
          if (awaitingPlacement && partner.window_start) {
            await require('./appointment-reminders').precloseWindowlessReminderInTx(trx, partner.id);
          }
          await recordCarriedPartner({ partner, pUpdate, updatedPartnerRows, partnerRewound, sib, date });
        }
        // Re-key the visit to the new stop from the rows as written: date, the
        // window union of its live members, stop key + seq (both stop locks
        // are held), the anchor's technician when this move reassigned it, and
        // a tracker-lifecycle reset when anything went back to the start of a
        // day. Same patch as moveVisitAsUnit's step 3.
        const retargeted = await vg.retargetVisitStopInTx(trx, {
          visitId: String(sib.visit_id),
          newDateStr: dateStr,
          ...(techOverride !== undefined ? { technicianId: techOverride } : {}),
          resetLifecycle: sibRewound || anyLivePartner || dateChanged,
          lockedKeys: carry.lockedKeys,
        });
        // The stop's landed start (the earliest live member) — the series
        // notice quotes it, not the occurrence's own start, as the unit
        // mover's notice quotes visitMove.visitStart.
        return { visitWindowStart: retargeted.windowStart };
      };
      const touched = [];
      for (let i = startIdx; i < siblings.length; i++) {
        const sib = siblings[i];
        // The live anchor (allowLive) moves like a single-job override;
        // every OTHER live/skipped row is still skipped — see the
        // cadence-math comment above.
        const isLiveAnchor = wasLive && String(sib.id) === String(serviceId);
        if (!RESCHEDULABLE.has(sib.status) && !isLiveAnchor) {
          skippedCount += 1;
          continue;
        }

        if (preservedFutureIds.has(String(sib.id))) {
          preservedOccurrences.push({ id: sib.id, date: dateOnly(sib.scheduled_date) });
          skippedCount += 1;
          continue;
        }
        const occurrenceIndex = i - startIdx;
        const isAnchor = occurrenceIndex === 0;
        // Memoized deduped projection — identical to what the collision
        // probe above locked and probed (codex #3509).
        const date = isAnchor
          ? newDate
          : projectOccurrenceDate(occurrenceIndex, sib);

        // Non-live rows rewind only when this row's date actually changes
        // (same-date landings keep a genuine same-day attempt intact).
        const sibDateChanges = String(date || '').split('T')[0]
          !== String(sib.scheduled_date instanceof Date
            ? sib.scheduled_date.toISOString()
            : sib.scheduled_date || '').slice(0, 10);
        const sibRewound = isLiveAnchor || (sibDateChanges && needsLifecycleRewind(sib));
        // GATE_TECH_SHIFT_HOURS: an automatic series move places the tapped
        // stop, so that stop obeys the shift. A later visit keeps its hours
        // and its technician and changes its day only (the date-only contract
        // below). A technician's set hours are the same every day and only
        // today's follow a clock-in (loadTechShifts). So only a later stop
        // that leaves today, or lands on it (a date exception keeps its
        // distance from the tapped visit, so one can), can sit inside the
        // shift on one day and outside it on the other: that stop is judged
        // too. Any other later visit is not, and one the office placed
        // outside the shift does not stop the plan.
        // The office's own move reads the shift for the tapped stop only: it
        // is told about that stop (D4 part 3c), and the stop's writes pin the
        // stored length the line was about, as a judged stop's do.
        const stopShiftLive = isAnchor
          ? techShiftHoursLive()
          : seriesShiftLive && [dateOnly(sib.scheduled_date), String(date).split('T')[0]].includes(shiftToday);
        // A series move mutates the DATE dimension it owns (owner ruling
        // 2026-08-28): the anchor takes the caller's window and lands on
        // 'confirmed' like any reschedule; every sibling KEEPS its own
        // window, status, tech and overrides — a Sep 10 1–3 PM visit moved
        // to Sep 15 8–10 AM must not silently make Oct–Dec 8–10 AM, and a
        // pending placeholder must stay a placeholder (isSeededPlaceholderRow
        // keys on status; plan-extend counts only pending rows). A kept
        // window is still a window this move writes onto a new date, so under
        // adminWindowRules it must satisfy the shared admin validator
        // (windows start on the hour — AGENTS.md); a sibling that can't is
        // named so the operator fixes that visit's time first instead of the
        // series silently carrying an off-hour start forward.
        let occurrenceWindow;
        // options.clearAnchorWindow: the caller's explicit "clear both bounds"
        // rides IN this transaction with the date move (the Edit appointment
        // modal) — the anchor lands windowless, never half-applied across
        // two transactions. Occupancy probes skip a windowless anchor, as
        // they do for any windowless row.
        const anchorCleared = isAnchor && options.clearAnchorWindow === true;
        let deferOccurrence = deferFuturePlacement && !isAnchor;
        if (anchorCleared || deferOccurrence) {
          occurrenceWindow = { start: null, end: null };
        } else if (isAnchor) {
          occurrenceWindow = seriesOccurrenceWindow(win, sib, options);
        } else {
          // A kept sibling window is still a window this move writes onto a
          // new date, so it passes the canonical validator on EVERY series
          // path (windows start on the hour — AGENTS.md), not only for admin
          // callers. Staff paths abort with the visit named (they can fix
          // that visit's time). Customer paths (web, SMS) must neither
          // dead-end on a legacy sibling's data nor silently change a
          // future appointment's time (the date-only contract; the
          // confirmation describes the anchor slot only — codex r14/hook r29):
          // the stored window is carried VERBATIM. The on-the-hour rule
          // governs newly selected windows; a kept legacy one is not a new
          // selection.
          try {
            occurrenceWindow = seriesOccurrenceWindow({ start: null, end: null }, sib, { ...options, adminWindowRules: true });
          } catch (err) {
            if (!(err && (err.statusCode === 422 || err.status === 422))) throw err;
            if (options.adminWindowRules === true) {
              err.message = `The future visit on ${dateOnly(sib.scheduled_date)} keeps a time this move can't carry forward (${err.message}) — fix that visit's time first, then move the series`;
              throw err;
            }
            occurrenceWindow = { start: sib.window_start || null, end: sib.window_end || null };
            logger.warn(`[rebooker] series sibling ${sib.id} keeps its off-hour window ${sib.window_start}–${sib.window_end || '?'} verbatim on its new date (${err.message})`);
          }
        }
        // An exception row this shift lands exactly on its cadence date has
        // rejoined the series — clear the flag (the only clearing path until
        // an explicit rejoin operation exists).
        const rejoinsCadence = !isAnchor && sib.date_exception === true
          && String(date).split('T')[0] === cadenceSlotDate(occurrenceIndex, sib);
        // Exception bookkeeping: the anchor now DEFINES the cadence (any
        // exception it carried is spent); a kept exception's series position
        // moves to its new cadence slot; a rejoined row is plain cadence again.
        const exceptionUpdate = isAnchor
          ? (sib.date_exception === true ? DATE_EXCEPTION_CLEAR : {})
          : (rejoinsCadence
            ? DATE_EXCEPTION_CLEAR
            : (sib.date_exception === true ? { date_exception_cadence_date: cadenceSlotDate(occurrenceIndex, sib) } : {}));
        const updateData = {
          scheduled_date: date,
          window_start: occurrenceWindow.start,
          ...(isAnchor && releasesHold ? { held_at: null, hold_released_at: new Date() } : {}),
          window_end: occurrenceWindow.end,
          status: isAnchor ? (options.pendingConfirmation === true ? 'pending' : (options.keepStatus === true && !sibRewound ? sib.status : 'confirmed')) : sib.status,
          ...(isAnchor && options.pendingConfirmation === true ? { customer_confirmed: false, confirmed_at: null } : {}),
          updated_at: trx.fn.now(),
          ...exceptionUpdate,
          ...customerPickEnd(sib, initiatedBy, occurrenceWindow.start),
          ...(sibRewound ? LIVE_LIFECYCLE_RESET : {}),
          // Day change invalidates the row's route sequence — clear it so the
          // destination day appends the stop (consumers sort NULLs last).
          ...(sibDateChanges ? { route_order: null } : {}),
          // Day-only promise (B3): a customer-driven series move records its intent in this same UPDATE; the office box
          // ("Customer asked for this time") is recorded on the anchor, the occurrence it was ticked for. A row whose date
          // and start stay (an end-only edit) keeps the intent of the slot it holds, as the single-visit writer does.
          ...moveIntentColumns(trx, options, {
            series: true, anchor: isAnchor, slotChanged: slotChangedBy(sib, { window_start: occurrenceWindow.start }, dateOnlyString(date)),
            assessment: await customerMoveAssessment(trx, options, sib),
          }),
        };
        // Rewound rows need the post-commit cleanup (tech pointer release +
        // customer tracker refresh) — collected here, applied after the trx
        // commits. The sibling SELECT is column-limited, so carry the
        // series' customer_id for the refresh payload. The anchor's flag is
        // tracked separately and drives the anchor cleanup block below —
        // keyed on THIS trx's fresh read (with the same date-change gate),
        // never the outer snapshot, so a concurrent tap after the outer
        // read is covered and a same-day edit that did NOT rewind never
        // clears an active tech.
        if (sibRewound) {
          if (String(sib.id) === String(serviceId)) {
            anchorRewound = true;
            rewoundAnchorRow = { ...sib, customer_id: service.customer_id };
          } else {
            rewoundSiblings.push({ ...sib, customer_id: service.customer_id });
          }
        }
        // The ANCHOR may carry a caller-chosen technician (the customer
        // self-serve path validated its slot against a specific tech's
        // route — dropping that assignment would bypass the slot's
        // conflict guarantee and strand the chosen opening). Same
        // advisory-lock + overlap guard as the single-visit path, scoped
        // to the anchor; siblings keep their existing techs. Callers that
        // omit the option (admin series shifts) are unaffected.
        // Anchor gate span, derived BEFORE the tech-scoped guard (codex
        // #3377 P1 r2): keying that guard on the raw window_end let a
        // null-end anchor skip the slot-reserve tech lock AND the tech
        // overlap query — slot-reservation writers take the tech lock but
        // not the date lock, so the later tech-blind probe alone cannot
        // serialize against them and both could commit an overlap under
        // READ COMMITTED. Stored end wins; else the duration-derived span.
        // Null under the kill switch so the guard keeps its legacy skip.
        const anchorGateEnd = !isAnchor ? null : (updateData.window_end || (
          process.env.REBOOKER_NULL_END_OCCUPANCY === 'off'
            ? null
            : occupancyProbeEnd(updateData.window_start, null, sib.estimated_duration_minutes)
        ));
        // Save-time eligibility (422 TECH_NOT_ASSIGNABLE) for the anchor —
        // whenever its technician is changing OR it lands on a different
        // DATE (tech-out P1): a date-only anchor move keeps its current
        // technician, but that tech may be marked out on the NEW date.
        // options.technicianId absent ⇒ use the anchor's OWN (retained)
        // technician_id, never a bare null (that would check "unassigned").
        const anchorTechChanges = isAnchor && Object.prototype.hasOwnProperty.call(options, 'technicianId');
        if (isAnchor && (anchorTechChanges || sibDateChanges)) {
          const anchorKeptTechId = anchorTechChanges ? (options.technicianId || null) : (sib.technician_id || null);
          await assertAssignableSlotTechnician(anchorKeptTechId, trx, String(date).split('T')[0], { initiatedBy, warnings: offDayWarnings, landed: { ...sib, ...updateData } });
        }
        // Same save-time eligibility check for every NON-anchor sibling
        // that lands on a new date (tech-out P1): a follower keeps its own
        // technician_id (siblings never take options.technicianId — that
        // only ever retargets the anchor), but that tech may be marked out
        // on the follower's NEW date even though the anchor's date is fine.
        // A same-date landing keeps whatever the row already had and needs
        // no re-check (that combination was already accepted before this
        // move).
        if (!isAnchor && sibDateChanges) {
          const sibKeptTechId = sib.technician_id || null;
          await assertAssignableSlotTechnician(sibKeptTechId, trx, String(date).split('T')[0], { initiatedBy, warnings: offDayWarnings, landed: { ...sib, ...updateData } });
        }
        let anchorProof = pickerRoute.NOT_PROVEN;
        if (anchorTechChanges) {
          updateData.technician_id = options.technicianId || null;
          // Tech change also invalidates the sequence (same rule as the
          // single-reschedule path above).
          if ((options.technicianId || null) !== (sib.technician_id || null)) {
            updateData.route_order = null;
          }
          if (options.technicianId && updateData.window_start && anchorGateEnd) {
            await trx.raw(
              'SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?::text))',
              ['slot-reserve', `${options.technicianId}:${String(date).split('T')[0]}`],
            );
            anchorProof = await proveMovedHour(trx, {
              options, row: sib, techId: options.technicianId, date: String(date).split('T')[0], windowStart: updateData.window_start, windowEnd: anchorGateEnd, excludeServiceIds: probeExcludeIds,
            });
            // Carried visit partners move with the anchor: their old slot is
            // not a clash for it.
            const overlap = useArrivalWindows ? null : await techRouteOverlap(trx, { date, techId: options.technicianId, start: updateData.window_start, end: anchorGateEnd, excludeIds: [sib.id, ...carry.partnerIds, ...anchorProof.ids] });
            if (overlap) {
              if (!overlapAdvisory) {
                throw Object.assign(new Error('That window conflicts with another job on the technician\'s route'), {
                  statusCode: 409,
                  isOperational: true,
                  code: 'SLOT_TAKEN',
                });
              }
              overlapWarnDates.add(String(date).split('T')[0]);
            }
          }
        }
        // Anchor tech-blind occupancy (shared module) — the tech-scoped
        // check above can't see technician-NULL rows and never ran at all
        // for techless anchors. Same throw/handling as the single-visit
        // path; sweptIds excludes every row this sweep is moving.
        if (isAnchor && updateData.window_start) {
          // Duration-aware span shared with the tech guard above (was flat
          // 60, which under-checked a >60-min anchor's tail). Under the
          // kill switch anchorGateEnd is null and this falls back to the
          // legacy flat-60 — this probe always ran, unlike the guard.
          const anchorOccEnd = anchorGateEnd
            || occupancyProbeEnd(updateData.window_start, updateData.window_end, null);
          const cached = pinnedConflictRows.get(String(sib.id));
          const anchorOccClash = cached || (await probeMoveConflicts({
            conn: trx,
            target: {
              id: sib.id,
              date: String(date).split('T')[0],
              windowStart: updateData.window_start,
              windowEnd: anchorOccEnd,
              technicianId: Object.prototype.hasOwnProperty.call(updateData, 'technician_id')
                ? updateData.technician_id : sib.technician_id,
              allowArrivalGrace: seriesWindowChanged(sib, updateData, sibDateChanges, anchorTechChanges),
              changes: updateData,
            },
            excludeServiceIds: [...probeExcludeIds, ...anchorProof.ids],
            arrivalExcludeServiceIds: arrivalExcludeFor(sib),
            options,
            travel: seriesTravel,
          })).rows;
          if (anchorOccClash.length) {
            if (anchorOccClash[0].warning) arrivalWarnings.set(String(date).split('T')[0], anchorOccClash[0].warning);
            if (!overlapAdvisory) {
              throw Object.assign(new Error('That window conflicts with another job on the technician\'s route'), {
                statusCode: 409,
                isOperational: true,
                code: 'SLOT_TAKEN',
              });
            }
            overlapWarnDates.add(String(date).split('T')[0]);
          }
        }
        if (anchorCleared) {
          // Legacy presentation fields too (same clear the windowless
          // sibling park applies) — a cleared anchor must not keep promising
          // the abandoned time through window_display / time_window.
          updateData.time_window = null;
          updateData.window_display = null;
        }
        updateData.track_token_expires_at = scheduledServiceTrackTokenExpiry(
          trx,
          date,
          updateData.window_end,
        );
        if (isMonthBasedPattern) {
          updateData.recurring_nth = opts.nth;
          updateData.recurring_weekday = opts.weekday;
        }

        // Non-anchor siblings land on recomputed cadence dates the route
        // never validated. Under the tech-blind invariant an UNASSIGNED row
        // still OCCUPIES its window — findConflictingVisits counts every
        // non-terminal row regardless of technician_id — so clearing
        // technician_id does NOT resolve a clash; it commits a double-booking
        // that then blocks later offers/reschedules. Unassignment is not a
        // resolution. The series path fixes each sibling's date
        // deterministically from the cadence (nextRecurringDate) and has no
        // tolerance search to slide an occurrence into a free window, so an
        // unplaceable NEAR-TERM sibling aborts the whole all-or-none shift
        // the same way the anchor and single-visit paths signal an
        // unresolvable conflict — throw SLOT_TAKEN, roll back, commit
        // nothing overlapping. BEYOND the clash horizon (see
        // SERIES_SIBLING_CLASH_HORIZON_DAYS) the overlap is with
        // placeholder-land, not a real route: commit the cadence date the
        // owner ruling calls for and flag the occurrence (`conflicted`) for
        // the callers' admin-review parking instead of dead-ending the
        // customer.
        let sibClashBeyondHorizon = false;
        if (!isAnchor && updateData.window_start) {
          // Kept-tech slot-reserve lock (rung 3) — same lock the anchor and
          // single-visit paths take, keeping the global order even though the
          // check itself is tech-blind: a concurrent assignment on this
          // tech+date must serialize behind us, not pass its own overlap
          // check and double-book before this trx commits.
          if (sib.technician_id) {
            await trx.raw(
              'SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?::text))',
              ['slot-reserve', `${sib.technician_id}:${String(date).split('T')[0]}`],
            );
          }
          // Null window_end (schema-legal) must not collapse the probe to a
          // zero-length window — mirror the SQL predicate's duration-or-60
          // fallback (was flat 60, which under-probed >60-min services).
          const occEnd = occupancyProbeEnd(
            updateData.window_start,
            updateData.window_end,
            process.env.REBOOKER_NULL_END_OCCUPANCY === 'off' ? null : sib.estimated_duration_minutes,
          );
          // Tech-blind occupancy (shared module) — a strict superset of the
          // old tech-scoped probe (it also catches technician-NULL rows and
          // ran even for techless siblings). sweptIds excludes exactly the
          // rows this sweep is moving; everything else counts (boosters,
          // pre-anchor cadence rows that stayed put, other plans).
          const cached = pinnedConflictRows.get(String(sib.id));
          const occClash = cached || (await probeMoveConflicts({
            conn: trx,
            target: {
              id: sib.id,
              date: String(date).split('T')[0],
              windowStart: updateData.window_start,
              windowEnd: occEnd,
              technicianId: sib.technician_id,
              allowArrivalGrace: seriesWindowChanged(sib, updateData, sibDateChanges, anchorTechChanges),
              changes: updateData,
            },
            excludeServiceIds: probeExcludeIds,
            arrivalExcludeServiceIds: arrivalExcludeFor(sib),
            options,
            travel: seriesTravel,
          })).rows;
          if (occClash.length) {
            if (occClash[0].warning) arrivalWarnings.set(String(date).split('T')[0], occClash[0].warning);
            if (overlapAdvisory) {
              // Staff-advisory mode (admin dispatch): overlaps never block a
              // save — collect the date for the warnings[] the route returns.
              overlapWarnDates.add(String(date).split('T')[0]);
            } else if (siblingClashWithinHorizon(date) || !occClash.every(isSeededPlaceholderRow)) {
              // A near-term projection onto an occupied window is a real
              // double-booking — and so is a far-out one whose occupant is
              // anything but a seeded placeholder (isSeededPlaceholderRow).
              // Abort all-or-none. subcode lets customer
              // surfaces explain that the WINDOW doesn't fit the plan (another
              // time may), instead of the misleading "just taken" retry loop
              // (code stays SLOT_TAKEN — rain-out and admin callers branch
              // on it and must keep working unchanged).
              throw Object.assign(new Error('That time doesn\'t work with this plan\'s upcoming visits — try another time or day'), {
                statusCode: 409,
                isOperational: true,
                code: 'SLOT_TAKEN',
                subcode: 'SERIES_PROJECTION',
              });
            } else {
              // Beyond the horizon and every occupant is a seeded
              // placeholder: commit the occurrence at its cadence date
              // WINDOWLESS. A windowless row carries no occupancy (the
              // probe's window predicate never matches it), so no two
              // occupying rows ever share the window — the invariant holds
              // — and the NULL window is the durable signal: dispatch
              // routes windowless rows freely and the operator retimes it
              // as the date approaches, exactly like a windowless prepay
              // seed. Flagged (`conflicted`) so callers park the review
              // notification as well.
              sibClashBeyondHorizon = true;
              // Hand off the windowless occurrence to auto-dispatch so it is never
              // stranded with both window_start and recurring_dispatch_due_date null.
              deferOccurrence = true;
              updateData.window_start = null;
              updateData.window_end = null;
              // Legacy presentation fields too: seeded children inherit the
              // parent's time_window, and customer-facing context / route
              // reorder fall back to window_display → time_window when
              // window_start is null — left alone they would keep promising
              // the abandoned time.
              updateData.time_window = null;
              updateData.window_display = null;
              // Expiry was derived from the timed window above — recompute
              // for the windowless row (helper applies its windowless default).
              updateData.track_token_expires_at = scheduledServiceTrackTokenExpiry(trx, date, null);
              logger.warn(`[rebooker] series re-anchor for ${serviceId}: occurrence ${sib.id} projected onto a seeded-placeholder window ${String(date).split('T')[0]} ${occurrenceWindow.start} beyond the ${SERIES_SIBLING_CLASH_HORIZON_DAYS}d clash horizon — committed at cadence WITHOUT a window, flagged for retiming`);
            }
          }
        }

        // GATE_TECH_SHIFT_HOURS: a judged stop's visit against the shift of
        // the technician it carries after this write (its final hours, after
        // the clash handling).
        await assertSeriesRowInsideShift(trx, { live: stopShiftLive, tapped: isAnchor, row: sib, update: updateData, dateStr: String(date).split('T')[0], dayChanges: sibDateChanges, initiatedBy, warnings: offDayWarnings });

        // Existing handoffs survive later staff/SMS/gate-off moves. Rebase
        // an untimed visit to its new due date; only a timed landing ends
        // its dispatch obligation. Use the final window after clash handling.
        const awaitingPlacement = !updateData.window_start
          && (deferOccurrence || !!sib.recurring_dispatch_due_date);
        if (deferOccurrence) updateData.recurring_dispatch_due_date = date;
        else Object.assign(updateData, recurringDispatchDuePatch(sib, updateData));
        if (awaitingPlacement) {
          updateData.time_window = null;
          updateData.window_display = null;
          updateData.route_order = null;
        }

        // Atomic optimistic guard for EVERY row — same contract as the
        // single-job path, and it carries the previously READ scheduling
        // fields, not just status: a concurrent reschedule usually leaves
        // status 'confirmed', so status alone would let this sweep
        // overwrite a newer date/window/tech edit. ANY raced row aborts
        // the whole trx — the series shift is all-or-none, so the customer
        // is never told "your visits moved" while one stayed on the old
        // cadence.
        const updated = await applyTrackLifecycleCas(
          trx('scheduled_services')
            .where({
              id: sib.id,
              status: sib.status,
              scheduled_date: sib.scheduled_date,
              window_start: sib.window_start,
              // GATE_VISIT_HOLD: no occurrence moves once held, except the anchor a person is releasing (pinned on original service.held_at).
              ...holdCasPredicate(isAnchor && releasesHold, isAnchor ? service : sib),
              // window_end and technician_id are overwritten by this sweep
              // (duration + the conflict-unassign decision were computed from
              // the values read above) — a concurrent resize/reassignment
              // must invalidate the match, not be steamrolled.
              window_end: sib.window_end ?? null,
              ...(deferFuturePlacement ? {
                auto_dispatch_locked: sib.auto_dispatch_locked ?? null,
                auto_dispatch_excluded: sib.auto_dispatch_excluded ?? null,
              } : {}),
              // Deferred placement decisions already depend on this value.
              // A reviewed proposal compares it above, and a pending landing
              // overwrites it. Pin every case so a customer confirmation
              // arriving after the read wins the race.
              ...((deferFuturePlacement || Array.isArray(options.expectOccurrences) || options.pendingConfirmation === true)
                ? { customer_confirmed: sib.customer_confirmed ?? null }
                : {}),
              technician_id: sib.technician_id ?? null,
              // the occurrence scope the reschedule_log freezes (Codex #5669 r2): an
              // edit to service or address after the read must miss, not be logged stale
              service_type: sib.service_type ?? null,
              service_id: sib.service_id ?? null,
              property_id: sib.property_id ?? null,
              // Reviewed proposals compare duration above, so their write
              // always pins it. Otherwise pin only when the occupancy probes
              // derived their span from it (null landing end + gate on): a
              // concurrent duration-only edit must invalidate the match —
              // same rationale as the single-path CAS (codex #3377 P1).
              // Also pinned when a start-only move derived this row's end
              // from its own duration (seriesOccurrenceWindow).
              // stopShiftLive: the shift check, or the office's line, read the stored length too.
              ...((Array.isArray(options.expectOccurrences)
                || (!updateData.window_end && process.env.REBOOKER_NULL_END_OCCUPANCY !== 'off')
                || (win.start && !win.end)
                || stopShiftLive)
                ? { estimated_duration_minutes: sib.estimated_duration_minutes ?? null }
                : {}),
            }),
          // Full tracker/lifecycle snapshot too: the sibRewound decision
          // came from this read — see the single-job CAS above.
          sib,
        )
          // RETURNING the snapshot columns: the persisted values (the
          // SQL-computed expiry, updated_at = the Undo version stamp) from
          // the same statement that wrote them — no second read.
          .update(updateData, SERIES_MOVE_SNAPSHOT_COLUMNS);
        const updatedRows = Array.isArray(updated) ? updated : null;
        if ((updatedRows ? updatedRows.length : updated) === 0) {
          throw Object.assign(new Error('Cannot reschedule — an appointment in this series changed concurrently'), {
            statusCode: 409,
            isOperational: true,
            code: 'SLOT_TAKEN',
          });
        }
        // Staff route insertion: every occurrence this sweep moves was checked by the staff
        // rule, so number its day in the order that check certified.
        if (updateData.window_start
          && (useArrivalWindows || options.placeInRoute === true)
          && (sibDateChanges || anchorTechChanges
            || String(updateData.window_start).slice(0, 5) !== String(sib.window_start || '').slice(0, 5))) {
          await placeMovedVisit(trx, { serviceId: sib.id, staffSave: overlapAdvisory, ...(overlapAdvisory === true ? { lateDays: true } : {}) });
        }
        await pickerRoute.keepProvenOrder(trx, anchorProof, sib.id);
        if (awaitingPlacement || sibClashBeyondHorizon || (anchorCleared && sib.window_start)) {
          // The row just went timed → windowless: pre-close its reminder in
          // THIS trx (windows_preclosed marker), or the sync trigger's
          // recompute leaves it armed for the 08:00 placeholder time.
          const AppointmentReminders = require('./appointment-reminders');
          await AppointmentReminders.precloseWindowlessReminderInTx(trx, sib.id);
        }

        if (updateData.status !== sib.status) {
          // transitioned_by is a UUID FK to technicians; the route
          // currently passes the sentinel 'admin' string for
          // initiatedBy, which would violate the FK. Until we plumb
          // the real authenticated admin UUID, leave this null —
          // reschedule_log.initiated_by below preserves the 'admin'
          // sentinel for the action audit.
          await trx('job_status_history').insert({
            job_id: sib.id,
            from_status: sib.status,
            to_status: updateData.status,
            transitioned_by: null,
          });
        }
        moveRows.push({
          id: sib.id,
          anchor: isAnchor,
          exception: !isAnchor && sib.date_exception === true && !rejoinsCadence,
          before: snapshotRow(sib),
          after: snapshotRow({ ...sib, ...updateData, ...(updatedRows?.[0] || {}) }),
        });
        // Grouped-visit partners ride this occurrence (GATE_SERIES_MOVE_CARRIES_VISIT).
        const carried = carry.byVisit.size
          ? await carryVisitPartners(sib, date, updateData, { isAnchor, anchorTechChanges, sibRewound, shiftLive: stopShiftLive })
          : null;
        touched.push({
          id: sib.id,
          date,
          windowStart: sibClashBeyondHorizon ? null : occurrenceWindow.start,
          windowEnd: sibClashBeyondHorizon ? null : occurrenceWindow.end,
          ...(carried?.visitWindowStart ? { visitId: String(sib.visit_id), visitWindowStart: carried.visitWindowStart } : {}),
          // True only for a BEYOND-horizon occurrence whose projected window
          // held a seeded placeholder — committed at its cadence date
          // WINDOWLESS (see above); near-term clashes and real-booking
          // clashes abort the whole trx and never reach here. Callers
          // (admin-dispatch, reschedule-public) park flagged occurrences as a
          // schedule_conflict admin notification for retiming; the tech is
          // KEPT.
          conflicted: sibClashBeyondHorizon,
          awaitingPlacement,
        });
      }

      // A call-booked package's follow-up (visit 2, linked by
      // parent_service_id — not a cadence sibling) stays spaced from its
      // primary. INSIDE this trx: the shift applies a delta and is not
      // idempotent, so it must land exactly once with the move (a replay of
      // a committed move must never re-run it). Tech-day locks it takes are
      // rung-3, after this trx's rung-1 date locks — the ordering contract.
      // occupancyHeld: rung 1 for the follow-ups' destination days was
      // taken with the sibling dates above. A child whose shifted slot is
      // booked keeps its date and becomes a warning on the result.
      const followUpReport = {};
      const followUpsShifted = await shiftCallFollowUpsForParentMove({
        conn: trx,
        parentServiceId: serviceId,
        fromDate: dateOnly(service.scheduled_date),
        toDate: seriesDateStr,
        occupancyHeld: true,
        // Series-scope moves carry no tech notices in this PR (fan-out).
        suppressTechNotice: true,
        // The exact rows rung 1 was taken for — a child that changed since
        // is judged against THIS set and skipped, never re-planned onto an
        // unlocked day (codex r12 P1).
        plan: followUpPlan,
        report: followUpReport,
        shiftLive: seriesShiftLive,
      });
      if (followUpsShifted > 0) {
        logger.info(`[rebooker] shifted ${followUpsShifted} call-created follow-up visit(s) with series anchor ${serviceId} (-> ${seriesDateStr})`);
      }
      // Same shift for each carried partner that landed on its planned day
      // (one that did not move, or moved elsewhere, keeps its follow-ups);
      // shifted and skipped children join the same report.
      await shiftCarriedFollowUps(trx, partnerFollowUpPlans, carriedMembers, followUpReport, seriesShiftLive);
      // Shifted call follow-ups ride the operation so the durable effects
      // pass syncs THEIR reminder rows too (codex r19 P1) — never part of
      // the cadence set (counts, ack, close, text).
      // Grouped-visit partners carried with an occurrence do NOT ride this
      // list: the series notice covers their visit, so the effects pass
      // syncs, closes and re-arms their reminders with the occurrences
      // (result.carriedVisitMembers).
      const followUpOccurrences = (followUpReport.shifted || []).map((k) => ({ id: k.id, date: k.date, windowStart: k.windowStart, windowEnd: k.windowEnd }));
      seriesFollowUpDates.push(...(followUpReport.shifted || []).flatMap((k) => [k.previousDate, k.date]));
      const followUpWarnings = (followUpReport.skipped || []).map((k) => (
        `The call-booked follow-up visit on ${k.day} kept its date — ${k.reason === 'shift'
          ? `its technician's shift on ${k.newDay} does not hold it` : `its shifted slot on ${k.newDay} is already booked`}; set it from dispatch`
      ));

      // One operation row per shift — the audit boundary, the idempotency
      // key for every side effect, and the Undo source of truth. Inside the
      // trx: a shift with no record is as bad as a record with no shift.
      // The partial unique index on operation_key (committed rows only)
      // makes two concurrent same-key requests serialize here — the loser
      // rolls back and replays the winner's result (see the catch below).
      seriesMoveId = crypto.randomUUID();
      if (opKey.derived) {
        // A derived key beyond the retry horizon is a NEW action on the same
        // slot: retire its predecessor so the committed-rows unique index
        // admits this move (the old row keeps its snapshots for Undo).
        await trx('series_moves')
          .where({ anchor_service_id: serviceId, operation_key: operationKey, status: 'committed' })
          .update({ status: 'superseded' });
      }
      // The replay payload is written WITH the row, in this trx — a
      // committed move whose result a later retry cannot see would let that
      // retry claim effects without any occurrences to sync.
      const exceptionCount = moveRows.filter((r) => r.exception).length;
      const seriesWarnings = [...overlapWarnDates].sort().map((d) => {
        const { slotOverlapWarning } = require('./scheduling/window-rules');
        return arrivalWarnings.get(d) || slotOverlapWarning(d);
      }).concat(followUpWarnings, [...offDayWarnings]);
      committedResult = {
        success: true,
        originalDate: dateOnly(service.scheduled_date),
        newDate,
        occurrencesRescheduled: touched.length,
        rescheduledOccurrences: touched,
        ...(deferFuturePlacement ? { futurePlacementDays: 3 } : {}),
        ...(preservedOccurrences.length ? { preservedOccurrences } : {}),
        deltaDays,
        skippedCount,
        exceptionCount,
        // The notification intent this operation was recorded with — every
        // effects pass (live, replay, reconciler) drives its text from it.
        notifyRequested: options.notifyRequested === true,
        // Advisory overlaps this staff move accepted (dates whose landing
        // window is already booked) — recorded WITH the operation so the
        // operator card is a marker-fenced, reconciled effect (codex r15
        // P1), never an in-memory alert a dying pass can lose.
        overlapDates: [...overlapWarnDates].sort(),
        arrivalWindowDates: [...arrivalWarnings.keys()].sort(),
        followUpOccurrences,
        ...(carriedMembers.length ? { carriedVisitMembers: carriedMembers } : {}),
        // Rows whose tracker lifecycle this move rewound — the replay /
        // reconciler cleanup set (replaySeriesMoveCleanup).
        rewoundIds: [...(anchorRewound ? [serviceId] : []), ...rewoundSiblings.map((row) => row.id)],
        ...(seriesWarnings.length ? { warnings: seriesWarnings } : {}),
      };
      await trx('series_moves').insert({
        id: seriesMoveId,
        ...failedMoveFields,
        movable_count: touched.length,
        skipped_count: skippedCount,
        exception_count: exceptionCount,
        // Conflicts and preserved future commitments both owe the
        // operator a card — the reconciler selects on this count.
        conflict_count: touched.filter((t) => t.conflicted).length + overlapWarnDates.size + preservedOccurrences.length,
        status: 'committed',
        rows: JSON.stringify(moveRows),
        result: JSON.stringify(committedResult),
      });

      // Each logged occurrence's own scope (service + property), from the rows this
      // sweep read under its locks — a series move never changes either, so it is
      // the scope the occurrence had when it moved (Codex #5669 r1).
      const partnerLogRows = moveRows.filter((r) => r.partner === true);
      const scopeOf = (row) => ({
        occurrence_service_type: (row && row.service_type) || null,
        occurrence_service_id: (row && row.service_id) || null,
        occurrence_property_id: (row && row.property_id) || null,
        occurrence_technician_id: (row && row.technician_id) || null,
      });
      const lockedAnchor = siblings.find((r) => String(r.id) === String(serviceId)) || service;
      // slot AND scope from the one locked anchor read (Codex #5669 r2 pre-push)
      await trx('reschedule_log').insert({
        scheduled_service_id: serviceId,
        customer_id: service.customer_id,
        original_date: lockedAnchor.scheduled_date,
        new_date: newDate,
        reason_code: `${reason}_series`,
        initiated_by: initiatedBy,
        original_window: lockedAnchor.window_start ? `${lockedAnchor.window_start}-${lockedAnchor.window_end}` : null,
        new_window: win.start ? `${win.start}-${win.end}` : null,
        series_move_id: seriesMoveId,
        ...scopeOf(lockedAnchor),
      });
      // Each carried partner gets its own per-service move record too —
      // consumers that read a move from reschedule_log (e.g. the SMS
      // commitment fulfillment check) must see it.
      for (const row of partnerLogRows) {
        await trx('reschedule_log').insert({
          scheduled_service_id: row.id,
          customer_id: service.customer_id,
          original_date: row.before.scheduled_date,
          new_date: row.after.scheduled_date,
          reason_code: `${reason}_series`,
          initiated_by: initiatedBy,
          original_window: row.before.window_start ? `${row.before.window_start}-${row.before.window_end}` : null,
          new_window: row.after.window_start ? `${row.after.window_start}-${row.after.window_end}` : null,
          series_move_id: seriesMoveId,
          ...scopeOf(row.scope),
        });
      }
      // Every occurrence this move wrote (anchor, recurring siblings, carried
      // partners — moveRows; preserved and skipped rows are not in it) whose slot
      // changed is rebooked: settle any flagged row of theirs. A row the move only
      // re-assigned (same date and window) keeps its flagged row.
      const notClosedOut = require('./not-closed-out');
      const slotOf = (r) => ({ date: r && r.scheduled_date, start: r && r.window_start, end: r && r.window_end });
      await notClosedOut.resolveForServices({
        serviceIds: moveRows.filter((r) => notClosedOut.slotChanged(slotOf(r.before), slotOf(r.after))).map((r) => r.id),
        resolution: 'rebooked', resolvedBy: initiatedBy, trx,
      });
      await require('./dispatch-alerts').autoResolveOverdueAlertsForReschedules({
        moves: moveRows, resolvedBy: options.actorId, initiatedBy, skipJobIds: seriesMoveFieldWorkIds(siblings, carry), trx,
      });
      const vacatedDays = new Map();
      for (const r of moveRows) {
        if (!r.before?.technician_id) continue;
        if (r.before.scheduled_date !== r.after?.scheduled_date || r.before.technician_id !== (r.after?.technician_id || null)) {
          vacatedDays.set(`${r.before.scheduled_date}|${r.before.technician_id}`, {
            date: r.before.scheduled_date,
            technicianId: r.before.technician_id,
          });
        }
      }
      for (const vacated of vacatedDays.values()) await clearLoneSourceDayRouteOrder(trx, vacated);
      await require('./scheduling/same-hour-tie-order').reconcileSameHourTiesAfterSeriesMove(trx, moveRows);

      return touched;
    }).catch(async (err) => {
      // A tech-day → callback-row cycle can choose this transaction as its
      // 40P01 victim. Series callbacks/accumulators cannot be retried safely;
      // map it before winner/failure telemetry interprets the outcome.
      if (err?.code === '40P01'
        && Object.prototype.hasOwnProperty.call(options, 'expectConflictSnapshot')) {
        throw Object.assign(new Error('This visit is being updated — reload and save again.'), {
          statusCode: 409, status: 409, isOperational: true, code: 'VISIT_CHANGED_RETRY',
        });
      }
      // The caller's transaction still holds its locks: the record of a failed move is written by the caller, after it.
      if (options.trx) throw Object.assign(err, { recordFailedMove: () => recordFailedSeriesMove(failedMoveFields, err) });
      // Two concurrent identical operations: the loser usually fails an
      // appointment CAS (SLOT_TAKEN) before it ever reaches the unique
      // series_moves insert (23505). On a transactional conflict, replay
      // ONLY a row proven to be this attempt's concurrent winner (committed
      // after the row the pre-trx lookup judged, same request, anchor now
      // where it left it) — the caller's action did happen. A slot conflict
      // or concurrent edit with no such winner is a real failure: an older
      // row under this key (the A→B row behind a C→B return move) must
      // never be reported as this attempt's success while the anchor sits
      // elsewhere.
      if (err?.code === '23505' || err?.statusCode === 409) {
        const winner = await findConcurrentSeriesMoveWinner(db, serviceId, opKey, observedPrior.row).catch(() => null);
        if (winner) return { replayedFrom: winner };
      }
      await recordFailedSeriesMove(failedMoveFields, err);
      throw err;
    });
    if (occurrencesRescheduled && occurrencesRescheduled.replayedFrom) {
      await replaySeriesMoveCleanup(occurrencesRescheduled.replayedFrom);
      return replaySeriesMoveWithQuality(occurrencesRescheduled.replayedFrom, newDate, serviceId, options);
    }

    // What follows the save. The anchor and the rows are as the transaction's own locked reads found them.
    const settle = () => this.settleSeriesMove({
      service, newDate, initiatedBy, options, seriesMoveId, committedResult, moveRows, carriedMembers, seriesFollowUpDates,
      rewound: wasLive || anchorRewound, rewoundAnchorRow, rewoundSiblings,
    });
    return { ...committedResult, settle, originalDate: service.scheduled_date, seriesMoveId, anchorBefore: moveRows.filter((r) => r.anchor).map((r) => ({ id: r.id, ...r.before }))[0] };
  }

  async settleSeriesMove(move) {
    const { service, newDate, initiatedBy, options, seriesMoveId, committedResult, moveRows, carriedMembers, seriesFollowUpDates } = move;
    const serviceId = service.id;
    const cleanupOk = await this.releaseRewoundVisits(move);
    // Only an operation that rewound something owes the marker (the
    // reconciler selects on rewoundIds); a plain move writes nothing here.
    if (move.rewound || move.rewoundSiblings.length) await markSeriesCleanupDone(seriesMoveId, cleanupOk);

    // Same escalation check the single-visit path runs — a series re-anchor
    // is still a reschedule of this visit, and the manual-review threshold
    // must not be bypassable by qualifying for the series path.
    try {
      await recordAutoRescheduleEscalation(db, {
        serviceId,
        customerId: service.customer_id,
        initiatedBy,
        originalDate: service.scheduled_date,
        newDate,
        originalWindow: service.window_start ? `${service.window_start}-${service.window_end}` : null,
        logContext: 'latest as a series re-anchor',
      });
    } catch (err) {
      logger.warn(`[rebooker] series escalation check failed for ${serviceId}: ${err.message}`);
    }

    // Same legacy-activation seam as the single-visit path (Codex #3361 r5
    // P0): the series update writes scheduled_services directly — a LEGACY
    // outbound-review anchor moved (and possibly texted) here would stay
    // customer_confirmed=false with its reminders, lead, and review card
    // stranded. Best-effort post-commit, at-most-once via the helper.
    // Carried partners bypassed the per-row move seam that activates them.
    for (const { id } of options.pendingConfirmation === true ? [] : [{ id: serviceId }].concat(carriedMembers)) {
      try {
        const { activateLegacyOutboundReviewRowIfNeeded } = require('./outbound-review-confirm');
        await activateLegacyOutboundReviewRowIfNeeded(db, id, 'rebooker-reschedule-series');
      } catch (activateErr) {
        logger.warn(`[rebooker] legacy outbound activation failed for series visit ${id}: ${activateErr.message}`);
      }
    }

    // Visit-group seam (visit-group-scope.md §2, R3 interim): every moved
    // occurrence whose stop no longer matches its visit detaches. Unit-
    // moves land with the #3562 collective-move integration. Best-effort.
    try {
      const { handleChildStopChanged } = require('./visit-groups');
      for (const { id: occId } of committedResult.rescheduledOccurrences) {
        // The anchor's own seam is deferred by a unit move (skipVisitSeam);
        // projected future occurrences keep the per-row seam — a series
        // shift never carries their same-day visit siblings (out of scope).
        if (!(options.skipVisitSeam && String(occId) === String(serviceId))) await handleChildStopChanged(occId);
      }
    } catch (vgErr) {
      logger.warn(`[rebooker] series visit-group stop seam failed for ${serviceId}: ${vgErr.message}`);
    }
    invalidateEstimateSlotCaches();
    // Same shared-Set convention as the single-visit path above: a caller
    // batching several series moves (rain-out's collective-anchor branch)
    // passes qualityDates and flushes it once itself (codex #4295 r2 P2).
    // Call-booked follow-ups shifted with the anchor move onto days no
    // series occurrence names (codex #4295 r1 P2).
    const dates = [...moveRows.flatMap((row) => [row.before?.scheduled_date, row.after?.scheduled_date]), ...seriesFollowUpDates];
    if (options.qualityDates) dates.filter(Boolean).forEach((date) => options.qualityDates.add(date));
    else await require('./scheduling/quality-after-change').refreshScheduleQualityAfterChange({ jobId: serviceId, dates });
  }

  // Live-anchor post-commit cleanup — same pattern as the single-job
  // override in reschedule(): free the tech_status pointer and push
  // the customer-tracker refresh so an open TrackPage doesn't sit on
  // the stale en-route / on-site screen. Keyed on the trx's OWN rewind
  // decision (`rewound` — fresh read, date-change gated), so a
  // same-day edit that preserved the lifecycle never clears an active
  // tech, and a concurrent tap after the outer read is still covered.
  // Answers whether every rewound row's tech pointer was released: until
  // series_moves.cleanup_done_at is stamped the reconciler re-runs
  // replaySeriesMoveCleanup for the operation (codex r14 P1).
  async releaseRewoundVisits({ service, options, rewound, rewoundAnchorRow, rewoundSiblings }) {
    let cleanupOk = true;
    if (rewound) {
      // The trx-fresh anchor row wins over the outer snapshot: a concurrent
      // reassignment between the two reads would otherwise clear the OLD
      // tech (or none) and leave the current tech pinned to the moved
      // visit. Falls back to the outer read when the fresh row carries no
      // tech — clearTechCurrentJob is conditional on the job pointer, so a
      // stale fallback is a no-op at worst.
      const anchorTechId = rewoundAnchorRow?.technician_id ?? service.technician_id;
      try {
        if (anchorTechId) await clearTechCurrentJob({ tech_id: anchorTechId, current_job_id: service.id, status: 'idle' });
      } catch (err) {
        cleanupOk = false;
        logger.error(`[rebooker] tech_status clear after live series reschedule failed for ${service.id}: ${err.message}`);
      }
      emitCustomerJobRefresh(
        { ...service, ...(rewoundAnchorRow || {}), id: service.id },
        options.pendingConfirmation === true ? 'pending' : 'confirmed',
      );
    }
    // Rewound non-anchor siblings get the same cleanup: release any tech
    // pinned to them and refresh open trackers. Siblings keep their own
    // status in the sweep, so the refresh carries it. Best-effort per row.
    for (const rewoundSib of rewoundSiblings) {
      try {
        const out = await applyLiveMovePostCommitEffects(rewoundSib, { toStatus: String(rewoundSib.status) });
        if (out && out.techCleared === false) cleanupOk = false;
      } catch (err) {
        cleanupOk = false;
        logger.error(`[rebooker] track-rewind cleanup failed for series sibling ${rewoundSib.id}: ${err.message}`);
      }
    }
    return cleanupOk;
  }

  // Read-only: where the NEXT plan visit lands for each candidate anchor
  // date. The customer reschedule page shows it beside Confirm
  // (GATE_RESCHEDULE_NEXT_VISIT_DATE). Same sibling selection and projector
  // as the move, so the date named is the cadence date the move writes.
  // Null when there is no later movable visit, or when the customer's move
  // would not write that date on it (nextVisitIsKept): the page must never
  // name a date the move will not write.
  async projectNextVisitDates(serviceId, candidateDates = [], options = {}) {
    const conn = options.conn || db;
    const sweep = await loadNextVisitSweep(conn, serviceId);
    if (!sweep) return null;
    // The mode the customer's move runs in (rescheduleSeries reads the same switch).
    const deferred = require('./auto-dispatch/config').isCustomerRecurringDispatchEnabled();
    if (await nextVisitIsKept(conn, sweep.next, { deferred, now: options.now })) return null;
    const { service, parent, swept, nextIdx, next } = sweep;
    const currentDate = dateOnly(service.scheduled_date);
    const byDate = {};
    // One read for every candidate: the customer and the preference are the
    // same for each projected date.
    const prefersNoWeekends = parent.skip_weekends
      ? true
      : !!(await customerPrefersNoWeekends(conn, parent.customer_id));
    // …and the closed days a deferred-placement move skips for the later
    // visits it hands to dispatch, so the date named is the date it writes.
    const closedDays = await loadSeriesClosedDays(conn, { deferred });
    const techWorkDaysById = await loadSeriesTechWorkDays(conn, {
      technicianIds: [service.technician_id, parent?.technician_id, ...swept.map((r) => r.technician_id)],
    });
    for (const raw of candidateDates) {
      const seriesDateStr = dateOnly(raw);
      // No entry for a time-only date, a repeat, or a lawn rounds one-off (size rule): that date moves this visit alone.
      if (!datesMoveSeries(service, currentDate, seriesDateStr) || byDate[seriesDateStr]) continue;
      const { cadenceSlotDate, projectOccurrenceDate } = await makeSeriesProjector({
        service, parent, newDate: seriesDateStr, seriesDateStr, conn, prefersNoWeekends, closedDays, techWorkDaysById,
      });
      // Walk the rows before it in sweep order, exactly as the move does: a
      // row that does not move still reserves its cadence slot.
      for (let i = 0; i < nextIdx; i++) {
        if (i === 0 || RESCHEDULABLE_STATUSES.has(swept[i].status)) projectOccurrenceDate(i, swept[i]);
        else cadenceSlotDate(i, swept[i]);
      }
      byDate[seriesDateStr] = projectOccurrenceDate(nextIdx, next);
    }
    return { currentDate: dateOnly(next.scheduled_date), byDate };
  }

  // Read-only preview of what rescheduleSeries would touch — the server
  // contract every surface renders ("Move visit + N future visits", the IB
  // pending-action card). No client computes N. Same sibling selection and
  // projector as the move; conflicts are probed without locks for the
  // projected SIBLINGS. Callers that apply admin window rules pass the same
  // option here so the disclosed anchor and kept sibling windows are
  // validated exactly as they will be during the move.
  async previewSeriesMove(serviceId, newDate, newWindow = {}, options = {}) {
    const conn = options.conn || db;
    const service = await conn('scheduled_services').where({ id: serviceId }).first();
    if (!service) throw Object.assign(new Error('Service not found'), { statusCode: 404 });
    const seriesDateStr = dateOnly(newDate);
    const empty = {
      collective: false, deltaDays: 0, movableCount: 0, skippedCount: 0,
      exceptionCount: 0, conflictCount: 0, conflicts: [], conflictSnapshot: [],
      firstAffectedDate: null, lastAffectedDate: null,
      // Size rule: a lawn rounds one-off moves this visit alone, so there is no series to preview.
      oneOff: roundsRowMoveIsOneOff(service, seriesDateStr),
    };
    if (service.is_recurring !== true || !datesMoveSeries(service, service.scheduled_date, seriesDateStr)) {
      return empty;
    }
    const parentId = service.recurring_parent_id || service.id;
    const parent = planRootFor(await conn('scheduled_services').where({ id: parentId }).first(), service);
    if (!parent || (!parent.is_recurring && !parent.recurring_pattern)) return empty;
    const TERMINAL = ['completed', 'cancelled'];
    const siblings = await conn('scheduled_services')
      .whereRaw('(id = ? OR (recurring_parent_id = ? AND is_recurring = true))', [parentId, parentId])
      .where('customer_id', service.customer_id)
      .whereRaw('COALESCE(date_exception_cadence_date, scheduled_date) >= ?::date', [seriesPosition(service)])
      .whereNotIn('status', TERMINAL)
      .orderByRaw('COALESCE(date_exception_cadence_date, scheduled_date) asc, scheduled_date asc')
      .select('id', 'status', 'customer_confirmed', 'scheduled_date', 'window_start', 'window_end', 'estimated_duration_minutes', 'date_exception', 'date_exception_cadence_date', 'property_id', 'technician_id', ...require('./visit-hold').heldColumn());
    const droppedIdx = siblings.findIndex((s) => String(s.id) === String(serviceId));
    if (droppedIdx === -1) return empty;
    // Every caller applies this preview as a staff ('admin') move (dispatch
    // board, Edit appointment, the call-proposal review card), so the dates it
    // discloses skip closed days exactly as that move will.
    const { deltaDays, cadenceSlotDate, projectOccurrenceDate } = await makeSeriesProjector({
      service, parent, newDate, seriesDateStr, conn, closedDays: await loadSeriesClosedDays(conn, { initiatedBy: 'admin' }),
    });
    // GATE_VISIT_HOLD: the preview classifies a held sibling as immovable, as the writer does.
    const swept = require('./visit-hold').markHeldSiblings(siblings.slice(droppedIdx), serviceId);
    // Staff surfaces move a live anchor (allowLive); every other live/skipped
    // row is counted-but-not-moved, exactly as the sweep does.
    const movable = swept.filter((row, idx) => RESCHEDULABLE_STATUSES.has(row.status)
      || (idx === 0 && LIVE_OVERRIDE_STATUSES.has(row.status)));
    const sweptIds = movable.map((row) => String(row.id));
    const dates = [];
    const occurrences = [];
    let conflictCount = 0;
    const conflicts = [];
    const conflictSnapshot = [];
    if (options.overlapAdvisory === true && options.adminWindowRules === true
      && arrivalWindowRoutingEnabled()) await preloadServiceLocations(conn, sweptIds);
    const seriesTravel = options.travelGap === true ? await resolveStopCoords(conn, serviceId) : undefined;
    for (let i = 0; i < swept.length; i++) {
      const row = swept[i];
      if (!movable.includes(row)) {
        // Same slot reservation the sweep makes for a skipped/live row, so
        // the disclosed dates are the dates the move writes (codex r10 P2).
        cadenceSlotDate(i, row);
        continue;
      }
      const date = projectOccurrenceDate(i, row);
      dates.push(date);
      const isAnchor = String(row.id) === String(serviceId);
      const occurrenceWindow = isAnchor ? newWindow : {};
      const anchorCleared = isAnchor && options.clearAnchorWindow === true;
      const disclosed = reviewedOccurrence(row, date, occurrenceWindow, options, anchorCleared);
      if (disclosed.to_start) {
        const windowEnd = occupancyProbeEnd(disclosed.to_start, disclosed.to_end, row.estimated_duration_minutes);
        const technicianId = isAnchor && Object.prototype.hasOwnProperty.call(options, 'technicianId')
          ? options.technicianId : row.technician_id;
        const probe = await probeMoveConflicts({
          conn,
          target: {
            id: row.id,
            date,
            windowStart: disclosed.to_start,
            windowEnd,
            technicianId,
            changes: {
              scheduled_date: date,
              window_start: disclosed.to_start,
              window_end: disclosed.to_end,
              technician_id: technicianId || null,
            },
          },
          excludeServiceIds: sweptIds,
          options,
          travel: seriesTravel,
        });
        if (probe.rows.length) {
          conflictCount += 1;
          conflicts.push({ occurrenceId: row.id, date, appointments: probe.snapshot.map((appointment) => ({
            id: appointment.conflict_id,
            service_name: appointment.service_type || 'Service',
            status: appointment.status,
            window_start: appointment.conflict_start,
            window_end: appointment.conflict_end,
            reason: appointment.reason,
            warning: appointment.warning,
          })) });
          if (!isAnchor && options.overlapAdvisory !== true
            && !siblingClashWithinHorizon(date) && probe.rows.every(isSeededPlaceholderRow)) {
            disclosed.to_start = null;
            disclosed.to_end = null;
          }
        }
        // A far placeholder made windowless has no destination to pin.
        if (disclosed.to_start) conflictSnapshot.push(...probe.snapshot);
      }
      occurrences.push(disclosed);
    }
    dates.sort();
    return {
      collective: true,
      deltaDays,
      movableCount: movable.length,
      // The exact set a surface acknowledges (seriesAckIds) — bound again at
      // commit against the locked sweep (expectOccurrenceIds).
      occurrenceIds: [...sweptIds].sort(),
      occurrences: occurrences.sort((a, b) => a.id.localeCompare(b.id)),
      skippedCount: swept.length - movable.length,
      exceptionCount: movable.filter((row, idx) => idx > 0 && row.date_exception === true).length,
      conflictCount,
      conflicts,
      conflictSnapshot: sortConflictSnapshot(conflictSnapshot),
      firstAffectedDate: dates[0] || null,
      lastAffectedDate: dates[dates.length - 1] || null,
    };
  }
}

// Side effects reschedule() applies around a live (en_route/on_site) move,
// shared with the raw movers that flip live rows → 'confirmed' outside
// SmartRebooker (admin bulk reschedule, IB reschedule_appointment, IB
// move_stops_to_day). Without these, a live move flips the row but:
//   1. skips the job_status_history append (the repo's audit trail) — runs
//      on `conn`, so a transactional caller keeps it atomic with the flip;
//   2. leaves tech_status pointing at the moved job (tech shows en route /
//      on site forever) — released best-effort, same as the post-commit
//      cleanup in reschedule(); clearTechCurrentJob only clears when the
//      pointer still targets this job;
//   3. leaves an open TrackPage on the stale live screen — refresh pushed.
// Call AFTER the caller's status UPDATE, and only for rows that were live.
// `svc` is the pre-update row (id / status / customer_id / technician_id);
// `actor` is the acting technician/staff uuid for history attribution
// (null = system, matching reschedule()'s own insert).
// Transactional half: the job_status_history append. Runs on `conn` so a
// transactional caller keeps it atomic with the status flip — and ONLY this
// half may run inside a caller's transaction (see below).
async function applyLiveMoveHistory(conn, svc, { actor = null } = {}) {
  if (String(svc.status) !== 'confirmed') {
    await conn('job_status_history').insert({
      job_id: svc.id,
      from_status: svc.status,
      to_status: 'confirmed',
      transitioned_by: actor,
    });
  }
}

// Post-commit half: tech_status release + customer tracker refresh. Both are
// externally visible outside the caller's transaction (clearTechCurrentJob
// writes via the GLOBAL db connection; the socket emit reaches clients
// immediately), so a transactional caller MUST run this only after a
// successful commit — otherwise a rollback leaves the tech cleared and
// clients holding a phantom refresh for a move that never happened. Matches
// reschedule()'s own post-commit sequencing above.
// toStatus: the operational status the customer refresh should carry —
// 'confirmed' for a genuine live move (the movers land those on
// 'confirmed'), the row's unchanged status for a tracker-evidence-only
// rewind (track_state was live but status never synced, so the move did
// not flip it).
// Returns { techCleared } so a durable caller (the series post-commit loop,
// replaySeriesMoveCleanup) can keep the operation reconcilable until every
// pinned technician is actually released (codex r14 P1).
async function applyLiveMovePostCommitEffects(svc, { toStatus = 'confirmed' } = {}) {
  let techCleared = true;
  if (svc.technician_id) {
    try {
      await clearTechCurrentJob({
        tech_id: svc.technician_id,
        current_job_id: svc.id,
        status: 'idle',
      });
    } catch (err) {
      techCleared = false;
      logger.error(`[rebooker] tech_status clear after live move failed for ${svc.id}: ${err.message}`);
    }
  }
  emitCustomerJobRefresh(svc, toStatus);
  return { techCleared };
}

// Convenience composition for NON-transactional callers (the IB movers run
// their UPDATE directly on db, so "after the update" is already
// post-commit). Transactional callers (admin bulk reschedule) must call the
// two halves separately: applyLiveMoveHistory on the trx, then
// applyLiveMovePostCommitEffects after the commit.
async function applyLiveMoveSideEffects(conn, svc, opts = {}) {
  // The two halves are INDEPENDENT for non-transactional callers: the move has
  // already committed, so the audit-history append is best-effort, but the
  // operational cleanup (tech_status release + tracker refresh) is not — a
  // failed history insert must NOT skip it, or the tech stays pinned to the
  // moved job and the customer sees a stale live tracker while the caller still
  // reports success. Catch (not await-through) the history append so cleanup
  // always runs; a history failure is still logged.
  try {
    await applyLiveMoveHistory(conn, svc, opts);
  } catch (err) {
    logger.error(`[rebooker] live-move history append failed for ${svc.id}: ${err.message}`);
  }
  await applyLiveMovePostCommitEffects(svc);
}

module.exports = new SmartRebooker();
// Read-only conflict probe (auto-dispatch shared model, 2026-09-26): the
// EXACT tech-blind occupancy + booked-interview check reschedule()'s own
// occupancy gate calls before every move (probeMoveConflicts -> scheduling/
// occupancy.js findConflictingVisits, includeInterviews:true), plus the
// probe-end rule it applies to an open-ended window (occupancyProbeEnd: the
// duration, else one hour). Both are pure reads — no locks, no writes —
// exported unchanged so auto-dispatch's candidate pre-filter asks the
// writer's own question instead of re-deriving it. The tech-scoped hard
// check reschedule() also runs is a strict subset of this tech-blind one
// (same status/hold/window rules, narrowed to one technician_id).
function invalidateEstimateSlotCaches() {
  try {
    require('./estimate-slot-availability').invalidateAllEstimates();
  } catch { /* best-effort */ }
}

module.exports.probeMoveConflicts = probeMoveConflicts;
module.exports.occupancyProbeEnd = occupancyProbeEnd;
module.exports.loadNextVisitSweep = loadNextVisitSweep;
// Shared with the IB schedule tools + bulk admin movers so every reschedule
// path applies the same live-lifecycle rewind (see comment on the constant).
module.exports.LIVE_LIFECYCLE_RESET = LIVE_LIFECYCLE_RESET;
module.exports.DATE_EXCEPTION_CLEAR = DATE_EXCEPTION_CLEAR;
module.exports.replaySeriesMoveWithQuality = replaySeriesMoveWithQuality;
module.exports.needsLifecycleRewind = needsLifecycleRewind;
module.exports.applyTrackLifecycleCas = applyTrackLifecycleCas;
module.exports.applyLiveMoveSideEffects = applyLiveMoveSideEffects;
module.exports.applyLiveMoveHistory = applyLiveMoveHistory;
module.exports.applyLiveMovePostCommitEffects = applyLiveMovePostCommitEffects;
module.exports.isMonthBasedRecurrence = isMonthBasedRecurrence;
// The one month-interval table; auto-dispatch/flex-tier.js reads it for a visit's band radius.
module.exports.MONTH_RECURRENCE_INTERVALS = MONTH_RECURRENCE_INTERVALS;
module.exports.leavesOwnRound = leavesOwnRound;
module.exports.makeSeriesProjector = makeSeriesProjector;
// Exported for tests: the per-occurrence window derivation (rollback toggle +
// admin window rules) the series mover applies to every sibling.
module.exports.seriesOccurrenceWindow = seriesOccurrenceWindow;
module.exports.collectiveMoveGateOn = collectiveMoveGateOn;
module.exports.movesAsSeries = movesAsSeries;
module.exports.assertSeriesWriteSetOwnedBy = assertSeriesWriteSetOwnedBy;
module.exports.replaySeriesMoveCleanup = replaySeriesMoveCleanup;
module.exports.dateExceptionStamp = dateExceptionStamp;
module.exports.singleMoveStamp = singleMoveStamp;
module.exports.nextRecurringDate = nextRecurringDate;
module.exports.recurrenceOrdinalOptions = recurrenceOrdinalOptions;
module.exports.SERIES_MOVE_SNAPSHOT_COLUMNS = SERIES_MOVE_SNAPSHOT_COLUMNS;
// Parity-test surface (series-move incident): the three nextRecurringDate copies
// must agree — see tests/recurring-date-parity.test.js.
module.exports.nextRecurringDate = nextRecurringDate;
module.exports.isCoVisitSameHourMoveAllowed = isCoVisitSameHourMoveAllowed;
module.exports.resolveSharedArrivalRebookerClash = resolveSharedArrivalRebookerClash;
