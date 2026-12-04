'use strict';

/**
 * Package follow-up guard for auto-dispatch (owner 2026-12-04).
 *
 * 2nd-treatment package follow-ups (flea, cockroach, bed bug, vehicle roach)
 * may be moved by auto-dispatch (owner 2026-12-03), subject to three guards:
 *   1. Visit 1 must be completed first — never move Visit 2 while Visit 1 is
 *      still pending/confirmed/uncompleted.
 *   2. Stay inside the protocol follow-up window (10-21 days after Visit 1's
 *      actual completion date, falling back to scheduled_date).
 *   3. Keep the same half-day (morning < 12:00, afternoon >= 12:00) when the
 *      customer has no explicit preferred_time_window, passed separately on
 *      ctx.packageFollowup so raw customer preferences stay untouched for
 *      change-detection comparisons.
 */
const { toDateStr, shiftDateStr } = require('./dates');
const { validDateOnly } = require('../../utils/date-only');
const { etDateString } = require('../../utils/datetime-et');
const { TWO_TREATMENT_PACKAGE_KEYS } = require('../typed-followup-obligation');

const MIN_FOLLOWUP_DAYS = 10;
const MAX_FOLLOWUP_DAYS = 21;
const NOON_MIN = 12 * 60;
const MORNING_WINDOW = Object.freeze({ key: 'morning', label: 'Morning (package follow-up)', startMin: 7 * 60, endMin: NOON_MIN });
const AFTERNOON_WINDOW = Object.freeze({ key: 'afternoon', label: 'Afternoon (package follow-up)', startMin: NOON_MIN, endMin: 18 * 60 });

function isPackageFollowupVisit(service) {
  if (!service) return false;
  if (service.source_action === 'package_followup_auto') return true;
  return Boolean(service.followup_source_service_id)
    && TWO_TREATMENT_PACKAGE_KEYS.has(service.service_key_snapshot);
}

function parseWindowStartMin(windowStart) {
  const m = String(windowStart || '').match(/^(\d{1,2}):(\d{2})/);
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  return (h >= 0 && h <= 23 && min >= 0 && min <= 59) ? h * 60 + min : null;
}

function halfDayWindowFor(windowStart) {
  const startMin = parseWindowStartMin(windowStart);
  if (startMin == null) return null;
  return startMin < NOON_MIN ? MORNING_WINDOW : AFTERNOON_WINDOW;
}

function visitOneAnchorDate(visit1) {
  if (!visit1) return null;
  const doneTs = visit1.actual_end_time || visit1.completed_at;
  if (doneTs) {
    const et = etDateString(new Date(doneTs));
    if (validDateOnly(et)) return et;
  }
  return toDateStr(visit1.scheduled_date);
}

/**
 * Evaluate package follow-up constraints for one service row.
 * Returns:
 *   - { skip: { reason_code, reason_description } } when the visit must stay put
 *   - { dateBounds: { minDate, maxDate }, halfDayWindow } when allowed to move
 *   - { skip: null, dateBounds: null, halfDayWindow: null } for non-package visits
 */
async function checkPackageFollowupGuard(service, conn) {
  if (!isPackageFollowupVisit(service)) {
    return { skip: null, dateBounds: null, halfDayWindow: null };
  }
  const sourceId = service.followup_source_service_id;
  if (!sourceId) {
    return {
      skip: {
        reason_code: 'PACKAGE_VISIT1_PENDING',
        reason_description: 'Package follow-up has no linked initial visit to verify completion',
      },
      dateBounds: null,
      halfDayWindow: null,
    };
  }

  let visit1;
  try {
    visit1 = await conn('scheduled_services')
      .where({ id: sourceId })
      .first('id', 'status', 'scheduled_date', 'actual_end_time', 'completed_at');
  } catch (err) {
    return {
      skip: {
        reason_code: 'PACKAGE_VISIT1_PENDING',
        reason_description: `Could not verify package initial visit (${err.message})`,
      },
      dateBounds: null,
      halfDayWindow: null,
    };
  }

  if (!visit1 || String(visit1.status || '') !== 'completed') {
    const st = visit1 ? String(visit1.status || 'unknown') : 'missing';
    return {
      skip: {
        reason_code: 'PACKAGE_VISIT1_PENDING',
        reason_description: `Package follow-up waits until initial visit is completed (visit 1 status: ${st})`,
      },
      dateBounds: null,
      halfDayWindow: null,
    };
  }

  const anchor = visitOneAnchorDate(visit1);
  if (!anchor) {
    return {
      skip: {
        reason_code: 'PACKAGE_VISIT1_PENDING',
        reason_description: 'Package follow-up initial visit has no usable completion date',
      },
      dateBounds: null,
      halfDayWindow: null,
    };
  }

  return {
    skip: null,
    dateBounds: {
      minDate: shiftDateStr(anchor, MIN_FOLLOWUP_DAYS),
      maxDate: shiftDateStr(anchor, MAX_FOLLOWUP_DAYS),
    },
    halfDayWindow: halfDayWindowFor(service.window_start),
  };
}

function clampDateWindow(dateFrom, dateTo, dateBounds) {
  if (!dateBounds) return { dateFrom, dateTo };
  return {
    dateFrom: dateBounds.minDate && dateFrom < dateBounds.minDate ? dateBounds.minDate : dateFrom,
    dateTo: dateBounds.maxDate && dateTo > dateBounds.maxDate ? dateBounds.maxDate : dateTo,
  };
}

function neighborMovesRespectPackageHalfDay(neighborMoves, destRows) {
  if (!neighborMoves || !neighborMoves.length) return true;
  const byId = new Map((destRows || []).map((r) => [String(r.id), r]));
  for (const move of neighborMoves) {
    const row = byId.get(String(move.id));
    if (!row || !isPackageFollowupVisit(row)) continue;
    const half = halfDayWindowFor(row.window_start);
    if (half && (move.toStart < half.startMin || move.toStart >= half.endMin)) return false;
  }
  return true;
}

module.exports = {
  MIN_FOLLOWUP_DAYS,
  MAX_FOLLOWUP_DAYS,
  isPackageFollowupVisit,
  halfDayWindowFor,
  visitOneAnchorDate,
  clampDateWindow,
  neighborMovesRespectPackageHalfDay,
  checkPackageFollowupGuard,
};
