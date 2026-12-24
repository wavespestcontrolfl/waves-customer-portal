/**
 * PLAN TAKEN-HOUR HAND-OFF (owner 2026-10-22, auto-dispatch audit decision
 * D4: "If the automatic visit plan lands on a taken time, leave the visit
 * without a time so the tool picks a free one").
 *
 * Two kinds of plan writer copy the plan's hour onto a new visit without
 * asking whether it is free, and the 10-22 audit traced double bookings to
 * them:
 *   - the follow-up seeder (recurring-appointment-seeder.js
 *     seedFollowUpsForParent: booking, estimate conversion, admin create),
 *     which has no clash check at all;
 *   - the series extensions (routes/admin-schedule.js: the nightly top-up and
 *     the completion-time extend through walkExtensionCandidates, and the
 *     plan-alert extend/convert actions), which insert on a clash and log it
 *     (cadenceSlotHandoffFields).
 * A new plan visit whose hour another customer's live visit already
 * holds is written WINDOWLESS and handed to auto-dispatch with its cadence
 * date as recurring_dispatch_due_date: the shape a series move gives a
 * deferred occurrence (rebooker.js rescheduleSeries; the due-date lifecycle
 * is scheduling/recurring-dispatch-due.js). The night tool places it within
 * three days of that date (gap-candidates.js) and its due-date notice tells a
 * person if it cannot (auto-dispatch/audit.js flagUnplacedVisits).
 *
 * "Taken" is the night tool's own double-booking rule
 * (auto-dispatch/current-conflict.js), read through the shared plan-writer
 * probe (window-rules.js seriesCandidateDateClashRows): a live stop in the
 * hour — tech-blind until the schedule is technician-scoped (then only the
 * new visit's own technician's stops and unassigned ones; isOtherStop), with the
 * writer's own statuses (rebooker.js probeMoveConflicts: no cancelled,
 * skipped, no-show or rescheduled row, nor a completed one) and the owner's
 * booked interviews (occupancy.js includeInterviews: a failed interview read
 * throws, as on every writer that reads them). The same
 * customer at the same place is one stop with the new visit, not a conflict
 * (current-conflict.js samePlaceIdsAt, measured from the new visit's own
 * place, which can differ from any stored row of its plan); the same
 * customer at another property, or at a place that cannot be read, is a
 * conflict (Codex #6476 r1, r2). Probe-only, no lock, like every plan-writer
 * probe; a same-instant booking can still overlap, and the night tool's
 * conflict read catches that one.
 *
 * Only from HANDOFF_MIN_DAYS_OUT days ahead: the night tool never moves a
 * visit inside its 73-hour freeze, so a nearer visit keeps its hour and the
 * double booking reaches a person through the needs-a-person notice, as
 * before.
 *
 * CALL FOLLOW-UP FREE HOUR (owner 2026-10-22, "fix", after the Oct 30 call
 * follow-up landed on another customer's 10 AM): the call pipeline's visit 2
 * (call-recording-processor.js) copies visit 1's hour when the call set no
 * time. When the same "taken" rule holds any of visit 2's span on its date (its hour, or
 * its whole job when longer), visit 2 takes the nearest whole hour that day
 * where that span fits the shift and is free (callFollowUpWindow): the
 * night tool never places a one-off visit (it loads recurring series only),
 * so the hour is chosen here. Unlike the plan writers' probe, it is read
 * under the call booking's own fence (occupancy.js fenceBookingDay, taken
 * just before), so two fenced call bookings cannot pick the same free hour.
 * A time set on the call, and a two-treatment package's visit 2 (visit 1's
 * time, owner 2026-10-04 "same time"), keep theirs; a day with no free hour
 * keeps the copied one, as before.
 *
 * OUTSIDE THE SHIFT (GATE_TECH_SHIFT_HOURS, owner 2026-11-19, D4): a new plan
 * visit whose block (the longer of its window and its length, as the movers
 * read it: window-rules.js shiftBlockMinutes) is not inside its technician's
 * shift that day is handed off the same way, taken or not. The night tool's
 * finder obeys the shift (find-time.js), so it places the visit at an hour
 * the shift holds. No technician, no set hours, the gate off or a failed
 * read: only the taken rule above decides.
 */
const { etDateString, addETDays } = require('../../utils/datetime-et');
const { toDateStr } = require('../auto-dispatch/dates');
const { seriesCandidateDateClashRows, parseHHMM, minutesToHHMM, shiftBlockMinutes } = require('./window-rules');
const { techShiftHoursLive } = require('../../config/feature-gates');
const { savepointScope } = require('../../utils/savepoint-read');
const { formatSmsTime } = require('../../utils/sms-time-format');
const { NOT_A_ROUTE_STOP_STATUSES } = require('../stops-ahead');

const HANDOFF_MIN_DAYS_OUT = 4;
// The rows that are no stop in the hour: the night tool's own
// (rebooker.js probeMoveConflicts).
const TAKEN_EXCLUDE_STATUSES = [...NOT_A_ROUTE_STOP_STATUSES, 'completed'];

// The first date the hand-off applies to (ET).
function firstHandoffDate(now = new Date()) {
  return etDateString(addETDays(now, HANDOFF_MIN_DAYS_OUT));
}

// The columns a hand-off writes (with `cols`, those the table has). The
// legacy presentation fields go too: customer-facing context and route
// reorder fall back to window_display, then time_window, when window_start is
// null (rebooker.js, deferred occurrence), so a copied one would keep
// promising the taken hour.
function handoffFields(date, cols = null) {
  const fields = {
    window_start: null,
    window_end: null,
    time_window: null,
    window_display: null,
    route_order: null,
    recurring_dispatch_due_date: toDateStr(date),
  };
  return cols ? Object.fromEntries(Object.entries(fields).filter(([key]) => cols[key])) : fields;
}

// Whether `row` (a new plan visit: customer, technician, date, window, and
// its own place fields) would land on an hour another stop holds, and is far
// enough out for the night tool to place it. False without a window, or
// inside HANDOFF_MIN_DAYS_OUT — nothing is read then.
async function takenHourHandoff(conn, row, { date = row?.scheduled_date, now = new Date(), shiftOf = null } = {}) {
  if (!row || !row.window_start) return false;
  const day = toDateStr(date);
  if (!day || day < firstHandoffDate(now)) return false;
  const resolvedShiftOf = shiftOf || await shiftsFor(conn, row.technician_id ? [row.technician_id] : [], now);
  if (await outsideShift(conn, row, day, { now, shiftOf: resolvedShiftOf })) return true;
  const shift = resolvedShiftOf.unread === true ? 'unread' : (row.technician_id ? resolvedShiftOf(row.technician_id, day) : null);
  return hourTaken(conn, row, day, { shift });
}

// The shifts of `technicianIds`, read in a savepoint scope of its own (utils/savepoint-read.js), so a failed read
// never aborts the writer's transaction. Gate off: no read. A failed read: no shift for anyone, logged.
async function shiftsFor(conn, technicianIds, now) {
  const none = () => null;
  if (!techShiftHoursLive() || !technicianIds.length) return none;
  try {
    const { loadTechShifts } = require('../technician-eligibility');
    return await savepointScope(conn, (c) => loadTechShifts(c, { technicianIds, now }));
  } catch (err) {
    require('../logger').warn(`[plan-taken-hour] shift hours unread (${err.message}); only the taken rule decides`);
    const unread = () => null;
    unread.unread = true;
    return unread;
  }
}

// Whether `row`'s block is outside its technician's shift on `day` (the header's last section). `shiftOf`: a
// batch's one read (handOffTakenHours); without it the row's own technician is read here.
async function outsideShift(conn, row, day, { now = new Date(), shiftOf = null } = {}) {
  if (!row.technician_id) return false;
  const shift = (shiftOf || await shiftsFor(conn, [row.technician_id], now))(row.technician_id, day);
  if (!shift) return false;
  const { startMin, endMin } = shiftBlockMinutes(row);
  return startMin < shift.startMin || endMin > shift.endMin;
}

function customerPremiseSnapshot(cust) {
  return {
    customer_address_line1: cust.address_line1 ?? null,
    customer_address_line2: cust.address_line2 ?? null,
    customer_city: cust.city ?? null,
    customer_state: cust.state ?? null,
    customer_zip: cust.zip ?? null,
  };
}

function stampedConflictsWithCustomer(base, cust) {
  if (!base.service_address_line1) return false;
  const { premiseStampConflicts } = require('../stamped-address');
  return premiseStampConflicts(base, {
    service_address_line1: cust.address_line1,
    service_address_line2: cust.address_line2,
    service_address_city: cust.city,
    service_address_zip: cust.zip,
  });
}

async function hydrateCandidateForSharedCheck(conn, row) {
  const { hasUsableCoords } = require('./shared-arrival-windows');
  const base = {
    ...row,
    id: row.id || '__plan_candidate__',
    visit_id: row.visit_id ?? null,
    service_address_line1: row.service_address_line1 ?? null,
    route_order: null,
    created_at: row.created_at || new Date(),
  };
  const hasCoords = hasUsableCoords(base);
  if (hasCoords && base.customer_address_line1 !== undefined) return base;
  if (!row.customer_id || typeof conn !== 'function') return hasCoords ? base : null;
  const cust = await conn('customers').where({ id: row.customer_id }).first(
    'latitude', 'longitude', 'address_line1', 'address_line2', 'city', 'state', 'zip',
  );
  if (!cust) return hasCoords ? base : null;
  if (!hasCoords && stampedConflictsWithCustomer(base, cust)) return null;
  const hydrated = {
    ...base,
    lat: hasCoords ? base.lat : cust.latitude,
    lng: hasCoords ? base.lng : cust.longitude,
    ...customerPremiseSnapshot(cust),
  };
  return hasUsableCoords(hydrated) ? hydrated : null;
}

async function sharedHourClearsTaken(conn, row, remaining, day, { shift = undefined } = {}) {
  const { sharedArrivalWindowsLive, isHardConflictRow, allSameCustomer, canShareHour, verifyTechDaySharedHours } = require('./shared-arrival-windows');
  if (!sharedArrivalWindowsLive() || !row.technician_id || row.visit_id != null || shift === 'unread') return false;
  if (!allSameCustomer(remaining, row.customer_id) || !canShareHour(row)) return false;
  if (remaining.some((r) => isHardConflictRow(r, row.technician_id))) return false;
  const candidate = await hydrateCandidateForSharedCheck(conn, row);
  if (!candidate) return false;
  // Probe-only writers (seeder, extensions, call follow-up) do NOT persist a new route_order,
  // so certify the EXACT currentOrder the inserted row will actually retain (no permutations,
  // no artificial insertion ahead of numbered later stops).
  const verdict = await verifyTechDaySharedHours(conn, {
    dateStr: day,
    techId: row.technician_id,
    candidateStop: candidate,
    enforceReturnBySix: true,
    allowEqualHourPermutations: false,
    shift,
  });
  return verdict.fits === true;
}

// Whether another stop holds `row`'s hour on `day`: the rule in the header.
async function hourTaken(conn, row, day, { shift = undefined } = {}) {
  const rows = await seriesCandidateDateClashRows(conn, row, day, {
    excludeStatuses: TAKEN_EXCLUDE_STATUSES,
    includeInterviews: true,
  });
  const { isOtherStop, samePlaceIdsAt } = require('../auto-dispatch/current-conflict');
  const clash = rows.filter((r) => isOtherStop(r, row));
  if (!clash.length) return false;
  // The new visit's own place: its fields with the plan's template address
  // override applied, exactly as both writers stamp it on the insert
  // (booking/visit-financial-stamps.js recurringServiceAddress).
  const { recurringServiceAddress } = require('../booking/visit-financial-stamps');
  const samePlace = row.customer_id
    ? await samePlaceIdsAt(conn, { ...row, ...recurringServiceAddress(row) }, clash)
    : new Set();
  const remaining = clash.filter((r) => !samePlace.has(String(r.id)));
  if (!remaining.length) return false;
  return !(await sharedHourClearsTaken(conn, row, remaining, day, { shift }));
}

// The whole-hour starts (minutes) at which a visit `spanMin` long fits the
// shift (scheduling/policy.js placementFitsShift), nearest to `plannedMin`
// first and the later of two equally near; `plannedMin` itself is not one.
function freeHourCandidates(plannedMin, spanMin) {
  const { SHIFT, placementFitsShift } = require('./policy');
  const starts = [];
  for (let start = SHIFT.startMinutes; start < SHIFT.endMinutes; start += 60) {
    if (start !== plannedMin && placementFitsShift(start, start + spanMin)) starts.push(start);
  }
  return starts.sort((a, b) => Math.abs(a - plannedMin) - Math.abs(b - plannedMin) || b - a);
}

// The window visit 2 of a call is written with (CALL FOLLOW-UP FREE HOUR,
// header): `planned` (its window_start, window_end and window_display) unless
// the call set no time, it is no package visit, and another
// stop holds part of its span on `date` — then the span at the nearest whole
// hour that day where it fits the shift and is free, or `planned` when there
// is none. The span is the planned window, or the job's `durationMinutes`
// when longer (the estimated_duration_minutes the insert stores; Codex #6495
// r1 P1: a three-hour job moved into a one-hour window would run past close
// over hours that read as free). The probe reads visit 2 as the writer
// inserts it: the technician it resolved and visit 1's place. The caller
// reads it after its booking fence; the reads run in their own savepoint of
// its transaction, so a failed read keeps `planned` and never aborts the
// booking. Never throws.
// GATE_TECH_SHIFT_HOURS: a moved hour also stays inside the technician's own
// shift hours that day (technician-eligibility.js loadTechShifts and
// shiftBounds), so the caller's shift check of the planned block still holds
// for the window it writes. No technician, no set hours or the gate off: only
// the company day above narrows, and nothing is read.
async function callFollowUpWindow(conn, { visit1 = {}, customerId, technicianId = null, date, durationMinutes = null }, planned, { hourStated = false, packageVisit = false } = {}) {
  const day = toDateStr(date);
  const plannedMin = parseHHMM(planned?.window_start);
  if (hourStated || packageVisit || !day || plannedMin == null) return planned;
  const plannedEndMin = parseHHMM(planned.window_end);
  const spanMin = Math.max(plannedEndMin > plannedMin ? plannedEndMin - plannedMin : 60, Number(durationMinutes) || 0);
  const span = (startMin) => ({ window_start: minutesToHHMM(startMin), window_end: minutesToHHMM(Math.min(startMin + spanMin, 23 * 60 + 59)) });
  const visit2 = {
    customer_id: customerId,
    technician_id: technicianId,
    property_id: visit1.property_id,
    service_address_line1: visit1.service_address_line1,
    service_address_line2: visit1.service_address_line2,
    service_address_city: visit1.service_address_city,
    service_address_zip: visit1.service_address_zip,
  };
  const logger = require('../logger');
  try {
    return await conn.transaction(async (sp) => {
      if (!await hourTaken(sp, { ...visit2, ...span(plannedMin) }, day)) return planned;
      const { loadTechShifts, shiftBounds } = require('../technician-eligibility');
      const shift = technicianId ? (await loadTechShifts(sp, { technicianIds: [technicianId] }))(technicianId, day) : null;
      for (const startMin of freeHourCandidates(plannedMin, spanMin)) {
        const held = shiftBounds(shift, startMin, startMin + spanMin);
        if (held.openMin > startMin || held.closeMin < startMin + spanMin) continue;
        const moved = { ...span(startMin), window_display: formatSmsTime(minutesToHHMM(startMin)) };
        if (!await hourTaken(sp, { ...visit2, ...moved }, day, { shift })) {
          logger.info(`[plan-taken-hour] call follow-up on ${day}: ${planned.window_start} is taken — ${moved.window_start} instead`);
          return moved;
        }
      }
      logger.warn(`[plan-taken-hour] call follow-up on ${day}: ${planned.window_start} is taken and no whole hour that day is free — keeping it`);
      return planned;
    });
  } catch (err) {
    logger.warn(`[plan-taken-hour] call follow-up free-hour check failed (${err.message}); keeping ${planned.window_start}`);
    return planned;
  }
}

// The seeder's batch: each row whose hour is taken comes back handed off
// (the fields `cols` has). Returns the rows; the input array is not changed.
async function handOffTakenHours(conn, rows, { now = new Date(), cols = null } = {}) {
  if (!Array.isArray(rows) || !rows.length) return rows;
  // One read of the hours for the batch's technicians (gate off: none).
  const shiftOf = await shiftsFor(conn, [...new Set(rows.map((row) => row?.technician_id).filter(Boolean))], now);
  const out = [];
  for (const row of rows) {
    out.push(await takenHourHandoff(conn, row, { now, shiftOf }) ? { ...row, ...handoffFields(row.scheduled_date, cols) } : row);
  }
  const handedOff = out.filter((row, i) => row !== rows[i]).length;
  if (handedOff) {
    require('../logger').info(`[plan-taken-hour] parent ${rows[0].recurring_parent_id}: ${handedOff} follow-up(s) seeded without a time (hour taken); auto-dispatch places them`);
  }
  return out;
}

module.exports = {
  HANDOFF_MIN_DAYS_OUT, TAKEN_EXCLUDE_STATUSES, firstHandoffDate, handoffFields,
  takenHourHandoff, handOffTakenHours, callFollowUpWindow,
};
