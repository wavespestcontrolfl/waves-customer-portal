'use strict';

/**
 * Two lines for the nightly audit (owner 2026-12-29: "add as much data to this auto dispatch agent as possible"):
 *   - why the visits the 4:10 AM run checked stayed where they were, from the run's own decision rows;
 *   - what the test-only multi-day planner would save. It changes nothing (multiday-shadow-runner.js).
 * Read-only: counts, minutes and codes, no customer data. A part that fails says so and never costs the email.
 */
const logger = require('../logger');
const { REASON_TEXT, reasonText, countList } = require('./skip-reasons-audit');

const CLOSE_CALL = 'no better spot by enough';
const CHANGED_MIDRUN = 'changed while the run was working';
const PROOFREADER = 'proofreader held it';
const STAY_TEXT = {
  NO_SCORE_IMPROVEMENT: CLOSE_CALL,
  NO_DRIVE_SAVING: 'would not save enough driving',
  NO_ROAD_DRIVE_SAVING: 'would not save enough driving on real roads',
  ROAD_CHECK_UNAVAILABLE: 'real-road check was not available',
  NO_VALID_SLOT: 'no open slot',
  NO_SLOT_MATCHING_PREFERENCE: 'no open slot that fits the customer\'s preferences',
  TIGHT_ARRIVAL_MARGIN: 'the new arrival would be too tight',
  SAME_TECH_CO_VISIT_KEPT: 'kept with another visit at the same home',
  NEARBY_MULTI_PROPERTY_PAIR_KEPT: 'kept near the customer\'s other property',
  CONFLICT_NO_NEAR_SLOT: 'overlaps another visit and has no close free slot',
  CONFLICT_PARTNER_MOVES: 'the visit it overlapped moves instead',
  BOUNCE_COOLDOWN: 'would go back to a day it just left',
  SUPERSEDED_DURING_RUN: CHANGED_MIDRUN,
  STALE_PLACEMENT: CHANGED_MIDRUN,
  VISIT_MOVE_INCOMPLETE: 'part of a grouped visit that could not move together',
  PAIR_COMMIT_ROLLED_BACK: 'a paired move could not be saved',
  PROOFREADER_HOLD: PROOFREADER,
  PROOFREADER_UNSURE: PROOFREADER,
  PROOFREADER_PERSON_HELD: PROOFREADER,
  MAX_CHANGES_REACHED: 'the nightly move limit was reached',
  SUNDAY_CAP_REACHED: 'the Sunday move limit was reached',
  DRY_RUN_RECOMMENDATION: 'would move, but moving is off',
  ROUTE_ORDER_CHANGED: 'kept in place, because the final route check refused the new time',
  ERROR: 'the move failed',
};
const stayText = (code) => STAY_TEXT[code] || REASON_TEXT[code] || reasonText(code);

/** The last decision of each checked visit that did not move, as [{ code, count }], most first; null when the read failed. */
async function loadStayReasons(conn, run) {
  if (!run) return [];
  try {
    const rows = await conn('auto_dispatch_audit_logs')
      .where({ auto_dispatch_run_id: run.id })
      .whereNot({ action: 'skipped' })
      .orderBy([{ column: 'created_at' }, { column: 'id' }])
      .select('id', 'scheduled_service_id', 'action', 'reason_code');
    // A grouped visit's siblings move with it and get no 'changed' row; the move stamps every row it moved (apply.js stampMovedRow).
    const moved = new Set((await conn('scheduled_services').where({ last_auto_dispatch_run_id: run.id }).select('id')).map((r) => String(r.id)));
    const last = new Map();
    for (const row of rows) {
      const visit = String(row.scheduled_service_id || row.id);
      if (row.action === 'changed') moved.add(visit);
      last.set(visit, row.reason_code || 'NO_REASON_RECORDED');
    }
    const counts = new Map();
    for (const [visit, code] of last) if (!moved.has(visit)) counts.set(code, (counts.get(code) || 0) + 1);
    return [...counts].map(([code, count]) => ({ code, count })).sort((a, b) => b.count - a.count || a.code.localeCompare(b.code));
  } catch (err) {
    logger.warn(`[auto-dispatch-audit] stay reasons read failed (${err.code || err.name || 'error'})`);
    return null;
  }
}

const totalOf = (reasons) => reasons.reduce((sum, r) => sum + r.count, 0);

/** One sentence for the email, or '' when every checked visit moved. */
function formatStayLine({ run, stayReasons }) {
  if (!run || !Number(run.total_evaluated)) return '';
  if (!stayReasons) return 'Why checked visits stayed: the reasons could not be read.';
  if (!stayReasons.length) return '';
  return `Why checked visits stayed (${totalOf(stayReasons)}): ${countList(stayReasons, stayText)}.`;
}

/** One log line with the count per reason code. */
function logStayReasons({ run, stayReasons }, todayEt) {
  if (!run || !stayReasons) return;
  const byCode = Object.fromEntries(stayReasons.map((r) => [r.code, r.count]));
  logger.info(`[auto-dispatch-audit] stays ${todayEt}: ${totalOf(stayReasons)} ${JSON.stringify(byCode)}`);
}

const PLANNER_WAIT_MS = 60 * 1000;

/** Tonight's planner run, after the night's moves are saved: { status: 'off' | 'shadow' | 'failed', ... }. Never throws. */
async function runPlannerPreview(nowDate, { run = null, waitMs = PLANNER_WAIT_MS } = {}) {
  let timer;
  try {
    const plan = run || ((opts) => require('./multiday-shadow-runner').runMultidayShadowIfEnabled(opts));
    return await Promise.race([
      plan({ now: nowDate }),
      new Promise((_resolve, reject) => { timer = setTimeout(() => reject(new Error('took too long')), waitMs); }),
    ]);
  } catch (err) {
    logger.warn(`[multiday-solver] shadow run failed (non-blocking): ${err.message}`);
    return { status: 'failed' };
  } finally {
    clearTimeout(timer);
  }
}

const PLANNER_HEAD = 'Multi-day planner (test only, nothing moved)';

function formatPlannerLine(planner) {
  if (!planner || planner.status === 'off') return '';
  // No baseline (savedDriveMin null): the planner ran out of time before it had looked at the schedule.
  if (planner.status !== 'shadow' || (!planner.degraded && planner.savedDriveMin == null)) return `${PLANNER_HEAD}: did not finish tonight.`;
  if (planner.degraded) return `${PLANNER_HEAD}: no estimate tonight, because a safety check could not be read.`;
  const moves = planner.moves.length;
  if (!moves) return `${PLANNER_HEAD}: found no move worth making in the next 30 days.`;
  return `${PLANNER_HEAD}: moving ${moves} visit${moves === 1 ? '' : 's'} to other days would save about ${Math.round(planner.savedDriveMin)} min of driving in total over the next 30 days.`;
}

module.exports = { STAY_TEXT, loadStayReasons, formatStayLine, logStayReasons, runPlannerPreview, formatPlannerLine };
