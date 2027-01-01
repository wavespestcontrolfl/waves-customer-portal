/**
 * Intelligence Bar — Scheduled Job Health Tools
 * server/services/intelligence-bar/job-health-tools.js
 *
 * One read over job_health (one row per named cron, upserted by the
 * cron-lock recorder): last run, last success, failure streaks, and
 * stuck-mid-run detection. This is the INTERNAL-automation half of the
 * observability story — the external services all have their own ops
 * modules; this answers "did the Monday pricing sweep / GA4 sync /
 * mileage sync actually run?"
 *
 * Coverage note: advisory-locked sweep jobs (runExclusive) report every
 * run. Queue-claim jobs (FOR UPDATE SKIP LOCKED) are fleet-safe without
 * the lock and appear only if their tick records through cron-lock's
 * recordLeaseFreeJobEnd (scheduled-sms-claim, scheduled-email-send).
 */

const db = require('../../models/db');
const logger = require('../logger');
const { isRegisteredCronJob, warmRegisteredCronJobs } = require('../../utils/registered-cron-jobs');

// A job still marked running whose start is older than this has almost
// certainly died mid-run (deploy restart, crash) — the recorder never got
// to write the end state.
const STUCK_RUNNING_MINUTES = 60;
// Cadences here range from every-minute sweeps to weekly digests, and the
// ledger carries no per-job cadence — 8 days is the staleness floor that is
// wrong for NO job: even a weekly job that stopped firing (unregistered,
// renamed, disabled) crosses it. Finer cadence reasoning is the model's job
// via last_success_age_minutes.
const STALE_SUCCESS_DAYS = 8;

const JOB_HEALTH_TOOLS = [
  {
    name: 'get_scheduled_job_health',
    description: `Health of the portal's own scheduled jobs (pricing sweeps, syncs, reminder/digest crons): last run, last success, consecutive failures, and jobs stuck mid-run. Failing-first ordering. The internal-automation counterpart to the external infra tools.
Use for: "did the Monday pricing sweep run?", "are the crons healthy?", "is anything failing repeatedly or stuck?"`,
    input_schema: {
      type: 'object',
      properties: {},
    },
  },
];

function classify(row, now) {
  if (row.last_status === 'failed') return 'failing';
  if (row.last_status === 'deploy_interrupted') {
    const startedMs = row.last_started_at ? new Date(row.last_started_at).getTime() : 0;
    const successMs = row.last_success_at ? new Date(row.last_success_at).getTime() : 0;
    const freshStart = startedMs > 0 && now - startedMs <= 24 * 60 * 60 * 1000;
    const freshSuccess = !successMs || now - successMs <= STALE_SUCCESS_DAYS * 24 * 60 * 60 * 1000;
    return freshStart && freshSuccess ? 'interrupted' : 'stale';
  }
  if (row.last_status === 'running') {
    const startedMs = row.last_started_at ? new Date(row.last_started_at).getTime() : 0;
    if (now - startedMs > STUCK_RUNNING_MINUTES * 60 * 1000) return 'stuck';
    return 'running';
  }
  // A "success" whose last win is ancient means the job stopped FIRING
  // (unregistered, renamed, disabled) — the failure mode that would
  // otherwise read as healthy forever.
  const successMs = row.last_success_at ? new Date(row.last_success_at).getTime() : 0;
  if (!successMs || now - successMs > STALE_SUCCESS_DAYS * 24 * 60 * 60 * 1000) return 'stale';
  return 'healthy';
}

async function getScheduledJobHealth({ includeRetired = false, isRegistered = isRegisteredCronJob } = {}) {
  const rows = await db('job_health').orderBy('job_name');
  if (isRegistered === isRegisteredCronJob) await warmRegisteredCronJobs();
  const now = Date.now();
  const activeRows = includeRetired ? rows : rows.filter((row) => isRegistered(row.job_name));
  const retiredExcluded = rows.length - activeRows.length;
  const jobs = activeRows.map(row => ({
    job: row.job_name,
    state: classify(row, now),
    last_status: row.last_status,
    last_started_at: row.last_started_at ? new Date(row.last_started_at).toISOString() : null,
    last_success_at: row.last_success_at ? new Date(row.last_success_at).toISOString() : null,
    last_success_age_minutes: row.last_success_at
      ? Math.round((now - new Date(row.last_success_at).getTime()) / 60000)
      : null,
    consecutive_failures: row.consecutive_failures || 0,
    last_duration_ms: row.last_duration_ms ?? null,
    last_error: row.last_error || null,
  }));
  const stateRank = { failing: 0, stuck: 0, stale: 1, interrupted: 2, running: 3, healthy: 4 };
  jobs.sort((a, b) => {
    const rank = (stateRank[a.state] ?? 4) - (stateRank[b.state] ?? 4);
    if (rank !== 0) return rank;
    return (b.consecutive_failures || 0) - (a.consecutive_failures || 0);
  });
  const unhealthy = jobs.filter(j => j.state === 'failing' || j.state === 'stuck' || j.state === 'stale').length;
  return {
    jobs,
    total: jobs.length,
    unhealthy,
    retired_excluded: retiredExcluded,
    note: `One row per active registered job that records its runs: the advisory-locked sweeps, plus two queue-claim ticks, scheduled-sms-claim (scheduled texts, every 5 minutes) and scheduled-email-send (scheduled emails, every minute). Retired jobs no longer in the codebase are excluded automatically. state=interrupted means a Railway deploy restart ended the last run cleanly (not a failure). state=stuck means marked running for over ${STUCK_RUNNING_MINUTES} minutes. state=stale means the last success is over ${STALE_SUCCESS_DAYS} days old. Fixing a failing job means reading its error and the code — nothing is restartable from here.`,
  };
}

async function executeJobHealthTool(toolName) {
  try {
    switch (toolName) {
      case 'get_scheduled_job_health': return await getScheduledJobHealth();
      default: return { error: `Unknown tool: ${toolName}` };
    }
  } catch (err) {
    logger.error(`[intelligence-bar:job-health] Tool ${toolName} failed:`, err);
    return { error: err.message };
  }
}

// getScheduledJobHealth is also the Ops-queue reader (services/ops-queue.js)
// so the tool and the page can never classify a job differently.
module.exports = { JOB_HEALTH_TOOLS, executeJobHealthTool, getScheduledJobHealth };
