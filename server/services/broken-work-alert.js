// Something of ours broke and it touches customers, money or today's schedule: ring the owner's phone
// (owner 2026-12-30: "yes, build the alerts that way"). Everything else that breaks goes to Claude's list and the
// 5:30 AM Morning Ops email, and rings nobody.
//
// Hourly in the daytime, on the external heartbeat cron. Two sources, both already judged elsewhere:
// - scheduled jobs: failingJobs() in failing-jobs-check.js (two failures in a row, or a run that never ended);
// - look-ups: what last night's broken-lookups-check.js found, for the names in its RINGS.
// One standing row for all of it. It rings when something new breaks, never again for the same thing, and closes by
// itself when nothing on the list is broken. Names only: a job's error text can carry customer data.

const db = require('../models/db');
const logger = require('./logger');
const { runExclusive } = require('../utils/cron-lock');
const { composeAdminAlert } = require('./admin-alert-compose');
const episodes = require('./admin-alert-episodes');
const { failingJobs } = require('./failing-jobs-check');
const { readBrokenLookups, lookupWords, RINGS } = require('./broken-lookups-check');

const DEDUPE_KEY = 'broken-work';
const BANNER_KIND = 'broken_work';

// The jobs that ring, by what they touch. A job that is not here goes to Claude's list only.
const RING_JOBS = Object.freeze({
  customers: [
    'appointment-reminders', 'scheduled-sms-claim', 'scheduled-email-send', 'automation-runner', 'transactional-email-provider-retry',
    'call-ingest-watchdog', 'call-processing-stall-watchdog', 'sms-operational-actions', 'email-operational-actions', 'lead-callback-scheduler',
    'followup-sla-watcher', 'call_promise_auto_fulfill', 'call_estimate_auto_send', 'estimate-follow-up', 'estimate-engagement-engine', 'renewal-reminders',
    'new-recurring-welcome-queue', 'reschedule-link-promises', 'overnight-banners',
  ],
  money: [
    'billing-monthly', 'billing-retries', 'invoice_card_smart_retry', 'invoice-issued-closeout-retry', 'draft_invoice_auto_send', 'invoice-followups',
    'autopay-pre-charge-reminders', 'balance-reminders', 'payer-statement-autoclose', 'payer-statement-followups', 'payment-expiry-check',
    'payment-failed-alert-sweep', 'prepay-charge-recovery', 'stripe-webhook-health', 'visit-closeout-resume', 'closeout-sweeper',
    'paid-visit-receipt-check', 'plaid-bank-sync',
  ],
  schedule: [
    'auto-dispatch-recurring', 'auto-dispatch-catch-up', 'auto-dispatch-rain-pass', 'moving-auto-apply', 'moving-auto-send', 'recurring-series-topup',
    'schedule-integrity-watchdog', 'route-check', 'visit-hold-sweep', 'storm-watch', 'missed-appointment-check', 'no-show-detector',
    'tech-late-detector', 'unassigned-overdue-detector', 'unassigned-timed-visits', 'plan-hold-lifecycle', 'day-replan-nightly',
  ],
});
const TOUCHES = { customers: 'customers', money: 'money', schedule: 'the schedule' };
const touchedBy = (job) => Object.keys(RING_JOBS).find((area) => RING_JOBS[area].includes(job));

function brokenJobs(jobs, nowMs) {
  return failingJobs(jobs, nowMs).filter(({ job }) => touchedBy(job)).map(({ job, kind, failures }) => ({
    key: `job:${job}`,
    name: job.replace(/[-_]/g, ' '),
    what: `It touches ${TOUCHES[touchedBy(job)]} and ${kind === 'hung' ? 'never finished' : `failed ${failures} times in a row`}.`,
  }));
}

function brokenLookups(state) {
  return (state?.broken || []).filter((name) => RINGS.includes(name)).map((name) => ({
    key: `lookup:${name}`, name: `the ${lookupWords(name)} look-up`, what: 'It failed twice last night, so Ask Waves cannot answer from it.',
  }));
}

function compose(items) {
  const [first] = items;
  const one = items.length === 1;
  return composeAdminAlert({
    area: 'System',
    action: one ? `fix ${first.name}` : `fix ${items.length} broken jobs`,
    why: one ? first.what : `${items.length} things that touch customers, money or the schedule stopped working.`,
    severity: 'needs-you',
    who: 'either',
    link: '/admin/agents',
    subject: { type: 'check', id: DEDUPE_KEY },
    doneWhen: 'count_zero',
  });
}

/** One hourly look. Returns the keys that are broken now. A read that fails throws, so job_health shows it. */
async function runBrokenWorkAlert({ now = new Date(), readHealth = require('./intelligence-bar/job-health-tools').getScheduledJobHealth } = {}) {
  const [health, lookups] = await Promise.all([readHealth(), readBrokenLookups()]);
  if (!Array.isArray(health?.jobs)) throw new Error('broken-work: the job_health read returned no job list');
  const items = [...brokenJobs(health.jobs, now.getTime()), ...brokenLookups(lookups)];
  const itemKeys = items.map(({ key }) => key);
  if (!items.length) {
    await episodes.closeAdminAlertKeys(db, [DEDUPE_KEY], 'count_zero', { now, resolution: 'Everything on this list works again' });
    return itemKeys;
  }
  const alert = compose(items);
  await episodes.raiseAdminAlertWithReopen('system', alert.headline, alert.why, {
    bell: true,
    bannerKind: BANNER_KIND,
    dedupeKey: DEDUPE_KEY,
    refreshOnDedupe: true,
    bumpOnRefresh: true,
    ringOnRefresh: (_row, meta) => itemKeys.some((key) => !(meta?.itemKeys || []).includes(key)),
    detail: items.map(({ name, what }) => `${name}: ${what}`).join('\n'),
    link: alert.link,
    metadata: { ...alert.metadata, itemKeys },
  });
  return itemKeys;
}

/** The hourly tick. Never throws. */
async function brokenWorkTick() {
  try {
    await runExclusive('broken-work-alert', () => runBrokenWorkAlert());
  } catch (err) {
    logger.error(`[broken-work-alert] failed: ${err.message}`);
  }
}

module.exports = { brokenWorkTick, runBrokenWorkAlert, RING_JOBS, DEDUPE_KEY, BANNER_KIND };
