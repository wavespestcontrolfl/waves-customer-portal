'use strict';

/**
 * Deterministic ($0/mo) same-night auto-dispatch move lock for 4:40 AM day re-plan
 * (owner 2026-12-17, Phase 1 single-pipeline guard).
 *
 * When a live (`mode = 'apply'`) 4:10 AM auto-dispatch run already moved a visit
 * onto `(dateStr, window_start)` earlier the same ET day, 4:40 AM day re-plan
 * keeps that visit fixed at its new slot so one customer is never churned twice
 * in 30 minutes across two overnight jobs.
 *
 * Scoped to `(new_scheduled_date, new_window_start)` on the current ET calendar
 * day: if a person moves the visit later, or on subsequent nights, the lock
 * naturally clears without stale stickiness.
 *
 * Leaf dependencies only (no require cycles with day-replan or rebooker).
 */
const logger = require('../logger');
const { validDateOnly } = require('../../utils/date-only');
const { etDateString, addETDays, parseETDateTime } = require('../../utils/datetime-et');
const { savepointRead } = require('../scheduling/savepoint-read');
const { normalizeWindowStart } = require('./proofreader-hold-lock');

const safeError = (err) => {
  try {
    return require('../notification-service').safeErrorSummary(err);
  } catch {
    return (err && (err.code || err.name)) || 'error';
  }
};

function sameEtDayRange(nowDate) {
  const ref = nowDate instanceof Date && !Number.isNaN(nowDate.getTime()) ? nowDate : new Date();
  const todayEt = etDateString(ref);
  const tomorrowEt = etDateString(addETDays(ref, 1));
  return {
    todayEt,
    dayStart: parseETDateTime(`${todayEt}T00:00`),
    dayEnd: parseETDateTime(`${tomorrowEt}T00:00`),
  };
}

async function querySameNightMoves(conn, ids, dateStr, { dayStart, dayEnd }) {
  const [auditRows, repackRows] = await Promise.all([
    conn('auto_dispatch_audit_logs as a')
      .join('auto_dispatch_runs as r', 'r.id', 'a.auto_dispatch_run_id')
      .where('r.mode', 'apply')
      .where('a.action', 'changed')
      .whereIn('a.scheduled_service_id', ids)
      .where('a.new_scheduled_date', dateStr)
      .where('a.created_at', '>=', dayStart)
      .where('a.created_at', '<', dayEnd)
      .select('a.scheduled_service_id', 'a.new_window_start'),
    conn('reschedule_log')
      .where({ initiated_by: 'auto_dispatch', reason_code: 'auto_dispatch_repack', new_date: dateStr })
      .whereIn('scheduled_service_id', ids)
      .where('created_at', '>=', dayStart)
      .where('created_at', '<', dayEnd)
      .select('scheduled_service_id', 'new_window'),
  ]);
  return [
    ...(auditRows || []).map((r) => ({ id: r.scheduled_service_id, start: r.new_window_start })),
    ...(repackRows || []).map((r) => ({ id: r.scheduled_service_id, start: r.new_window })),
  ];
}

function indexMovedStarts(rows) {
  const byVisit = new Map();
  for (const r of rows || []) {
    if (r?.id == null) continue;
    const key = String(r.id);
    if (!byVisit.has(key)) byVisit.set(key, new Set());
    byVisit.get(key).add(normalizeWindowStart(r.start));
  }
  return byVisit;
}

function partitionRows(list, throwOnError) {
  const locked = new Set();
  const queryable = [];
  for (const row of list) {
    if (row.window_start === undefined) {
      if (throwOnError) throw new Error(`same-night-move-lock requires window_start on visit ${row.id}`);
      locked.add(row.id);
    } else {
      queryable.push(row);
    }
  }
  return { locked, queryable };
}

function readSameNightRows(conn, ids, dateStr, range, throwOnError) {
  if (!throwOnError && conn && conn.isTransaction === true) {
    return savepointRead(conn, (dbh) => querySameNightMoves(dbh, ids, dateStr, range));
  }
  return querySameNightMoves(conn, ids, dateStr, range);
}

/**
 * Load visit IDs from `rows` already moved onto `(dateStr, row.window_start)`
 * by a live (`mode = 'apply'`) auto-dispatch run earlier the same ET day.
 */
async function loadSameNightAutoDispatchMoveIds(conn, rows, dateStr, nowDate = new Date(), { throwOnError = false } = {}) {
  const list = Array.isArray(rows) ? rows.filter((r) => r && r.id != null) : [];
  if (!list.length) return new Set();
  if (!validDateOnly(dateStr)) {
    if (throwOnError) throw new Error('same-night-move-lock requires a valid YYYY-MM-DD dateStr');
    return new Set(list.map((r) => r.id));
  }
  const { locked, queryable } = partitionRows(list, throwOnError);
  if (!queryable.length) return locked;

  const ids = [...new Set(queryable.map((r) => r.id))];
  const range = sameEtDayRange(nowDate);
  let auditRows;
  try {
    auditRows = await readSameNightRows(conn, ids, dateStr, range, throwOnError);
  } catch (err) {
    if (throwOnError) throw err;
    logger.warn(`[day-replan] same-night auto-dispatch lock read failed (${safeError(err)}); locking stops fail-closed`);
    return new Set(list.map((r) => r.id));
  }

  const movedStarts = indexMovedStarts(auditRows);
  for (const row of queryable) {
    const starts = movedStarts.get(String(row.id));
    if (starts && starts.has(normalizeWindowStart(row.window_start))) {
      locked.add(row.id);
    }
  }
  return locked;
}

module.exports = {
  sameEtDayRange,
  loadSameNightAutoDispatchMoveIds,
};
