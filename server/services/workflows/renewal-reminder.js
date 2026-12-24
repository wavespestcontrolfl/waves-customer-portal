const logger = require('../logger');

// Counters that mean the termite renewal sweep did something worth a log
// line: EVERY action counter runTermiteAnnualRenewalSweep returns (Codex
// #4971 r8 P2 — a night whose only work was recovery, a withdrawal, a
// resolved charge outcome or a late-paid alert, logs too). The *Scanned
// counters are not activity: a quiet night stays silent. A test pins this
// list against the sweep's own counts object, so a new action counter can't
// be missed. The leg lives outside checkAndSend so that function's
// complexity stays at its baseline.
const TERMITE_RENEWAL_ACTIVITY_KEYS = [
  'unanchoredBelled', 'staleOverdueBelled',
  'minted', 'charged', 'failed', 'skipped',
  'graceLapsed', 'graceReconciliationDeferred', 'graceRetiredSettled',
  'lapseEffectsReconciled', 'reconcileSkipped', 'reconcileNeverReachedStripeBelled',
  'reconcilePendingOutcomeResolved', 'latePaidBelled', 'withdrawn', 'parentRenewedStamped',
];

// Every numeric counter the sweep returned, scanned and action alike.
function termiteRenewalSummary(counts) {
  return Object.entries(counts)
    .filter(([, value]) => typeof value === 'number')
    .map(([key, value]) => `${key}=${value}`)
    .join(', ');
}

// A step that logs its own failure and lets the next step run reports it here.
// checkAndSend throws once after the last step, so job_health records the failure
// (runExclusive records one only when the body throws).
function noteFailedPasses(failedSteps, step, result) {
  if (result?.failedPasses?.length) failedSteps.push(step);
}

// The restamp sweep logs a failed candidate query and returns its summary.
// Both runners (the hourly tick in scheduler.js and the leg below) call this
// inside the shared 'annual-prepay-restamp-sweep' lock, so that job's
// job_health row records the failed pass.
function throwIfRestampFailed(summary) {
  if (summary?.failedPasses?.length) {
    throw new Error(`annual-prepay restamp: ${summary.failedPasses.length} pass(es) failed (${summary.failedPasses.join(', ')})`);
  }
  return summary;
}

function throwIfStepsFailed(failedSteps) {
  if (failedSteps.length > 0) {
    throw new Error(`renewal-reminders: ${failedSteps.length} step(s) failed (${failedSteps.join(', ')})`);
  }
}

async function runTermiteRenewalChargeLeg(failedSteps = []) {
  try {
    const { runTermiteAnnualRenewalSweep } = require('../termite-annual-renewal-charge');
    const renewalCharge = await runTermiteAnnualRenewalSweep();
    if (!TERMITE_RENEWAL_ACTIVITY_KEYS.some((key) => renewalCharge[key])) return;
    logger.info(`Termite annual renewal charge: ${termiteRenewalSummary(renewalCharge)}`);
  } catch (err) {
    logger.error(`Termite annual renewal charge sweep failed: ${err.message}`);
    failedSteps.push('termite renewal charge');
  }
}

// Re-applies annual-prepay coverage to live paid terms whose canonical visits
// were left unstamped because a stamp pass failed (webhook activation only
// logs). Runs BEFORE the covered-term sweep so the sweep's pending-window
// reconcile sees freshly stamped rows. Outside checkAndSend for the same
// complexity reason as the termite leg; never throws (a failure is added to
// failedSteps, which checkAndSend turns into one throw after the last leg).
async function runPrepayRestampLeg(prepay, failedSteps = []) {
  try {
    const service = prepay || require('../annual-prepay-renewals');
    if (service.restampUnstampedActiveTerms) {
      // Same lease as the hourly tick (scheduler.js): the two runners never
      // overlap, and a held lease just skips this leg until the next tick.
      const { runExclusive } = require('../../utils/cron-lock');
      // Thrown inside the lock, so the restamp lease's own job_health row records it.
      await runExclusive('annual-prepay-restamp-sweep', async () => throwIfRestampFailed(await service.restampUnstampedActiveTerms()));
    }
  } catch (err) {
    logger.error(`Annual prepay restamp sweep failed: ${err.message}`);
    failedSteps.push('prepay restamp');
  }
}

// Office bells before a prepaid year, termite plan or termite bond ends. Office only: they text,
// email and charge nobody. Outside checkAndSend for the same complexity reason as the
// legs above; never throws (a failure is added to failedSteps, and the other bell still runs).
async function runPrepayYearEndBellLeg(failedSteps = []) {
  const bells = [
    ['prepay year end bell', () => require('../prepay-year-end-bell').runPrepayYearEndBell()],
    ['termite bond bell', () => require('../termite-bond-ask').runTermiteBondBell()],
  ];
  for (const [step, runBell] of bells) {
    try {
      const { raised, closed } = await runBell();
      if (raised || closed) logger.info(`${step}: raised=${raised}, closed=${closed}`);
    } catch (err) {
      logger.error(`${step} failed: ${err.message}`);
      failedSteps.push(step);
    }
  }
}

class RenewalReminder {
  /**
   * The daily prepaid-plan upkeep. Despite the job's name it texts and emails no customer: every plan that ends
   * is asked about in person (owner 2026-12-22 for prepaid years, 2026-12-24 for termite plans and bonds).
   * annual-prepay-renewals.js checkAndSend, the old customer notices, is no longer called from anywhere.
   */
  async checkAndSend() {
    let annualPrepay = null;
    // Every step below logs its own failure and the next step still runs;
    // a failed step is named here and thrown once, after the last step.
    const failedSteps = [];
    try {
      annualPrepay = require('../annual-prepay-renewals');
      if (annualPrepay.activatePaidPendingTerms) await annualPrepay.activatePaidPendingTerms();
    } catch (err) {
      logger.error(`Annual prepay activation failed: ${err.message}`);
      failedSteps.push('prepay activation');
    }

    // Restamp leg first (see runPrepayRestampLeg): a stamp pass that failed
    // at activation must not leave a covered visit billing on top of the
    // prepay any longer than one daily run.
    await runPrepayRestampLeg(annualPrepay, failedSteps);

    // Daily catch-all reconcile for live covered terms: recovers
    // pending-window settle/credit/reversal work whose one-shot
    // payment/refund hook was lost to a transient error (idempotent — see
    // reconcileCoveredTermsSweep). Independent try/catch: a sweep failure
    // must not silence the reminders below.
    try {
      const prepay = annualPrepay || require('../annual-prepay-renewals');
      if (prepay.reconcileCoveredTermsSweep) {
        const summary = await prepay.reconcileCoveredTermsSweep();
        noteFailedPasses(failedSteps, 'prepay covered-term sweep', summary);
      }
    } catch (err) {
      logger.error(`Annual prepay covered-term sweep failed: ${err.message}`);
      failedSteps.push('prepay covered-term sweep');
    }

    // Termite annual plan: the automatic renewal charge (slice 6b, dark
    // behind GATE_TERMITE_ANNUAL_PLAN — no-ops end to end while the gate is
    // off). Mints a renewal successor for every due, witnessed, undecided
    // termite term, charges the saved consented method at most once, and
    // voids/retires any successor whose grace period lapsed unpaid.
    // Independent try/catch (inside the helper), same as every other leg
    // in this workflow.
    await runTermiteRenewalChargeLeg(failedSteps);

    // Office bell before a prepaid year ends.
    // Own try/catch inside the helper: a failure here must not silence the legs below.
    await runPrepayYearEndBellLeg(failedSteps);

    throwIfStepsFailed(failedSteps);
    return { sent: 0 };
  }
}

module.exports = new RenewalReminder();
// The hourly restamp tick (scheduler.js) shares this check, inside the same lock.
module.exports.throwIfRestampFailed = throwIfRestampFailed;
module.exports._private = { TERMITE_RENEWAL_ACTIVITY_KEYS, runTermiteRenewalChargeLeg };
