/**
 * tech-late-detector — dispatch alert runner (every 5 minutes via
 * initScheduledJobs, gated by GATE_CRON_JOBS). Clears held/ended alerts and
 * runs the communication-evidence no-show detector sweep (`no-show-detector.js`).
 */
const db = require('../models/db');
const logger = require('./logger');

// In-process mutex matches dashboard-alerts-cron.js. node-cron fires
// regardless of whether the prior tick finished, and the detector
// query + per-row createAlert chain can take a few seconds on a
// busy day. The mutex prevents a slow tick + the next scheduled tick
// from racing inside ONE Node process. Cross-process races (Railway's
// zero-downtime deploy overlap, or future multi-replica scaling) are
// covered by the partial unique index — see header.
let isRunning = false;

async function runTechLateCheck() {
  if (isRunning) {
    logger.info('[tech-late-detector] previous tick still running, skipping this fire');
    return { created: 0, skipped: true };
  }
  isRunning = true;
  try {
    return await runInner();
  } finally {
    isRunning = false;
  }
}

// A visit that became a street-level address hold AFTER a late alert was raised for it was never dispatched,
// so the alert is moot. Resolve those through the existing alert resolver (auto: true, the system-resolve
// stamp every status-driven resolve uses), on the detector's own tick — no write in the hold promotion.
async function resolveAlertsForHeldVisits() {
  try {
    const { OVERDUE_ALERT_TYPES, resolveAlert } = require('./dispatch-alerts');
    const { heldVisitSubquery } = require('./street-level-hold');
    const open = await db('dispatch_alerts as a')
      .whereIn('a.type', OVERDUE_ALERT_TYPES)
      .whereNull('a.resolved_at')
      .whereNotNull('a.job_id')
      .whereExists(function heldVisit() {
        // The hold predicate is keyed on the visit alias: join the alert's visit through a nested select.
        this.select(1).from('scheduled_services as s').whereRaw('s.id = a.job_id')
          .whereExists(function holdCard() { heldVisitSubquery(this, 's'); });
      })
      .select('a.id');
    for (const { id } of open) await resolveAlert({ id, auto: true });
    if (open.length) logger.info(`[tech-late-detector] resolved ${open.length} late alert(s) for visits that are now address holds`);
    // GATE_VISIT_HOLD: a visit put on hold ("customer will call") is off the route too, so its open late alert is moot.
    // Same resolver; a separate read so the address-hold query above is untouched.
    if (require('./visit-hold').visitHoldLive()) {
      const onHold = await db('dispatch_alerts as a')
        .whereIn('a.type', OVERDUE_ALERT_TYPES)
        .whereNull('a.resolved_at')
        .whereNotNull('a.job_id')
        .whereExists(function heldByCustomer() {
          this.select(1).from('scheduled_services as s').whereRaw('s.id = a.job_id').whereNotNull('s.held_at');
        })
        .select('a.id');
      for (const { id } of onHold) await resolveAlert({ id, auto: true });
      if (onHold.length) logger.info(`[tech-late-detector] resolved ${onHold.length} late alert(s) for visits now on hold`);
    }
  } catch (err) {
    logger.warn(`[tech-late-detector] held-visit alert resolve failed: ${err.message}`);
  }
}

// An open late card whose visit has since ended (on_site, completed, cancelled, skipped, no_show) is moot.
// Only transitionJobStatus closes the cards on a status change; the other writers that cancel or complete
// a visit skip autoResolveOverdueAlertsForJob, and the scan above covers only yesterday and today, so those
// cards never close. Sweep them on the detector's own tick, whatever the no-show gate says. auto: true
// stamps payload.superseded_at, so a visit whose status is later reversed can still raise a fresh card.
// Best-effort: a failure here must never stop the scan.
async function resolveAlertsForEndedVisits() {
  try {
    const { OVERDUE_ALERT_TYPES, OVERDUE_ALERT_AUTO_RESOLVE_STATUSES, resolveAlert } = require('./dispatch-alerts');
    const open = await db('dispatch_alerts as a')
      .join('scheduled_services as s', 's.id', 'a.job_id')
      .whereIn('a.type', OVERDUE_ALERT_TYPES)
      .whereNull('a.resolved_at')
      .whereIn('s.status', [...OVERDUE_ALERT_AUTO_RESOLVE_STATUSES])
      .select('a.id');
    for (const { id } of open) await resolveAlert({ id, auto: true });
    if (open.length) logger.info(`[tech-late-detector] resolved ${open.length} late alert(s) for visits that have already ended`);
  } catch (err) {
    logger.warn(`[tech-late-detector] ended-visit alert resolve failed: ${err.message}`);
  }
}

async function runInner() {
  await resolveAlertsForHeldVisits();
  await resolveAlertsForEndedVisits();
  const tracking = require('./no-show-detector');
  const { runExclusive } = require('../utils/cron-lock');
  const result = await runExclusive('no-show-detector', () => tracking.sweep(db));
  // Surface the failed tick, but do NOT record it: every path that returns
  // no_connection (no lock slot, a lease taken past the tick deadline, a
  // deadline crossed before the body) has already written that failed
  // occurrence itself through cron-lock's own recordMissedTick/
  // recordJobEnd. Recording it a second time here overwrote the original
  // timing and error and counted ONE skipped tick as TWO consecutive
  // failures in job health (codex P2 round 5). lease_held is another
  // instance holding the job — normal, not a failure.
  if (result?.skipped && result.reason !== 'lease_held') {
    throw new Error(`tracking tick skipped: ${result.reason || 'no_connection'}`);
  }
  return result;
}

module.exports = {
  runTechLateCheck,
  resolveAlertsForHeldVisits,
  resolveAlertsForEndedVisits,
};
