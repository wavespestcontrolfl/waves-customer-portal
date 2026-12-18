'use strict';

/**
 * Deterministic ($0/mo) proofreader-hold lock for non-proofreader automated
 * schedule movers (day-replan, booking-make-room, full-day-repack neighbors).
 *
 * When a live (`mode = 'apply'`) 04:10 AM auto-dispatch run logs
 * `PROOFREADER_HOLD` or `PROOFREADER_PERSON_HELD` on a visit's current
 * `(scheduled_date, window_start)` placement, same-day re-timers must keep
 * that visit fixed at that slot. No `allow` supersede is applied here: a later
 * human/customer move or an `auto_dispatch` move approved by the live
 * proofreader shifts the visit off the held `(date, window_start)`.
 *
 * Leaf dependencies only (no require cycles with day-replan or rebooker).
 */
const logger = require('../logger');
const { validDateOnly } = require('../../utils/date-only');
const { savepointRead } = require('../scheduling/savepoint-read');

const PROOFREADER_HOLD_REASON_CODES = Object.freeze([
  'PROOFREADER_HOLD',
  'PROOFREADER_PERSON_HELD',
]);

const safeError = (err) => {
  try {
    return require('../notification-service').safeErrorSummary(err);
  } catch {
    return (err && (err.code || err.name)) || 'error';
  }
};

function normalizeWindowStart(value) {
  if (value === undefined) return undefined;
  if (value === null || value === '') return null;
  const m = /^\s*(\d{1,2}):(\d{2})/.exec(String(value));
  return m ? `${m[1].padStart(2, '0')}:${m[2]}` : String(value).trim();
}

async function queryProofreaderHoldRows(conn, ids, dateStr) {
  return conn('auto_dispatch_audit_logs as a')
    .join('auto_dispatch_runs as r', 'r.id', 'a.auto_dispatch_run_id')
    .where('r.mode', 'apply')
    .whereIn('a.scheduled_service_id', ids)
    .where('a.old_scheduled_date', dateStr)
    .whereIn('a.reason_code', PROOFREADER_HOLD_REASON_CODES)
    .select('a.scheduled_service_id', 'a.old_window_start');
}

function indexHeldStarts(auditRows) {
  const byVisit = new Map();
  for (const r of auditRows || []) {
    if (r?.scheduled_service_id == null) continue;
    const key = String(r.scheduled_service_id);
    if (!byVisit.has(key)) byVisit.set(key, new Set());
    byVisit.get(key).add(normalizeWindowStart(r.old_window_start));
  }
  return byVisit;
}

function partitionRowsByWindowStart(list, throwOnError) {
  const locked = new Set();
  const queryable = [];
  for (const row of list) {
    if (row.window_start === undefined) {
      if (throwOnError) throw new Error(`proofreader-hold-lock requires window_start on visit ${row.id}`);
      locked.add(row.id);
    } else {
      queryable.push(row);
    }
  }
  return { locked, queryable };
}

function readHoldRows(conn, ids, dateStr, throwOnError) {
  if (!throwOnError && conn && conn.isTransaction === true) {
    return savepointRead(conn, (dbh) => queryProofreaderHoldRows(dbh, ids, dateStr));
  }
  return queryProofreaderHoldRows(conn, ids, dateStr);
}

/**
 * Load visit IDs from `rows` whose `(dateStr, row.window_start)` placement
 * carries an active `PROOFREADER_HOLD` or `PROOFREADER_PERSON_HELD` from a live
 * (`mode = 'apply'`) auto-dispatch run.
 *
 * - `throwOnError = false` (planning / booking-make-room): fails CLOSED by
 *   locking all input rows on DB error; uses `savepointRead` inside an active
 *   transaction so a lookup failure never aborts an outer booking transaction.
 * - `throwOnError = true` (apply / writer-level chokepoint transactions):
 *   throws on invalid input, missing `window_start`, or DB error so the write
 *   transaction aborts and rolls back cleanly.
 */
async function loadProofreaderHoldIds(conn, rows, dateStr, { throwOnError = false } = {}) {
  const list = Array.isArray(rows) ? rows.filter((r) => r && r.id != null) : [];
  if (!list.length) return new Set();
  if (!validDateOnly(dateStr)) {
    if (throwOnError) throw new Error('proofreader-hold-lock requires a valid YYYY-MM-DD dateStr');
    return new Set(list.map((r) => r.id));
  }

  const { locked, queryable } = partitionRowsByWindowStart(list, throwOnError);
  if (!queryable.length) return locked;

  const ids = [...new Set(queryable.map((r) => r.id))];
  let auditRows;
  try {
    auditRows = await readHoldRows(conn, ids, dateStr, throwOnError);
  } catch (err) {
    if (throwOnError) throw err;
    logger.warn(`[day-replan] proofreader hold read failed (${safeError(err)}); locking stops fail-closed`);
    return new Set(list.map((r) => r.id));
  }

  const heldStarts = indexHeldStarts(auditRows);
  for (const row of queryable) {
    const starts = heldStarts.get(String(row.id));
    if (starts && starts.has(normalizeWindowStart(row.window_start))) {
      locked.add(row.id);
    }
  }
  return locked;
}

module.exports = {
  PROOFREADER_HOLD_REASON_CODES,
  normalizeWindowStart,
  loadProofreaderHoldIds,
};
