/**
 * Bouncie Mileage Cron Jobs
 *
 * Scheduled tasks for mileage sync, summary computation, and job re-matching.
 * Uses node-cron with America/New_York timezone.
 */

const cron = require('../utils/scheduled-cron');
const db = require('../models/db');
const logger = require('./logger');
const mileageService = require('./bouncie-mileage');
const { etDateString, addETDays } = require('../utils/datetime-et');
const { fillRecentTripCoordinates } = require('./mileage-trip-coords');
const { fillTripGallons } = require('./vehicle-mileage');
const { runExclusive, runWithHealth } = require('../utils/cron-lock');

async function runLockedAutoMatch(sinceDays, label) {
  const sinceDate = etDateString(addETDays(new Date(), -sinceDays));
  const lockRes = await runExclusive('bouncie-mileage-auto-match', async () => {
    const matched = await mileageService.autoMatchUnclassifiedTrips({ sinceDate });
    const returns = await mileageService.tagJobReturnTrips();
    logger.info(`[bouncie-crons] ${label}: ${returns.tagged} trip(s) back from a job tagged`);
    const allBusiness = await mileageService.tagAllBusinessTrips();
    logger.info(`[bouncie-crons] ${label}: ${allBusiness.tagged} trip(s) of all-business trucks tagged`);
    return matched;
  });
  if (lockRes?.skipped) {
    logger.info(`[bouncie-crons] ${label} skipped (${lockRes.reason || 'locked'})`);
    return;
  }
  const r = lockRes || { scanned: 0, autoTagged: 0, ratePending: 0, promoted: 0 };
  logger.info(`[bouncie-crons] ${label}: ${r.autoTagged} tagged, ${r.ratePending} rate-pending, ${r.promoted} promoted (${r.scanned} scanned)`);
}

const SYNC_DAYS = 3;

async function runDailySync() {
  const failed = [];
  // The past 3 days, not just yesterday: a night that was missed or failed is made up by the next one.
  // Trips already on file are skipped by their Bouncie id.
  const now = new Date();
  const fromDate = etDateString(addETDays(now, -SYNC_DAYS));
  const toDate = etDateString(addETDays(now, -1));

  // Sync from Bouncie API using existing bouncie service
  let syncResult = null;
  try {
    const BouncieService = require('./bouncie');
    const bouncie = BouncieService.default || BouncieService;
    const instance = typeof bouncie === 'function' ? new bouncie() : bouncie;

    if (instance && typeof instance.syncMileage === 'function') {
      syncResult = await instance.syncMileage(fromDate, toDate);
      logger.info(`[bouncie-crons] Sync result: ${JSON.stringify(syncResult)}`);
    }
  } catch (syncErr) {
    failed.push('Bouncie sync');
    logger.error(`[bouncie-crons] Bouncie sync error: ${syncErr.message}`);
  }

  // Copy GPS start/end points from the trip-data log into trips that lack coordinates (never throws).
  // Before auto-matching, the summary, and the 01:40 trip link, which read those coordinates.
  await Promise.all([fillRecentTripCoordinates(db), fillTripGallons(db)]);
  try { await runLockedAutoMatch(3, 'Daily auto-match'); } catch (err) {
    failed.push('auto-match');
    logger.error(`[bouncie-crons] Daily auto-match error: ${err.message}`);
  }

  // Compute daily summaries for every vehicle and day in that window that had trips
  const vehicleDays = await db('mileage_log')
    .where('trip_date', '>=', fromDate)
    .where('trip_date', '<=', toDate)
    .whereNotNull('equipment_id')
    .distinct('equipment_id', 'trip_date');

  // Its month too: a trip made up on the 2nd can belong to the month just closed.
  const { failures } = await mileageService.recomputeSummariesForTrips(vehicleDays);
  if (failures) failed.push('daily summary');

  if (failed.length) throw new Error(`${[...new Set(failed)].join(', ')} failed`);
  logger.info(`[bouncie-crons] Daily sync complete: ${vehicleDays.length} vehicle day(s) summarized`);
}

async function runMonthlySummary() {
  let failed = 0;
  // Previous month
  const now = new Date();
  const prevMonth = new Date(now.getFullYear(), now.getMonth() - 1, 1);
  const monthStr = prevMonth.toISOString().split('T')[0];

  // Find all equipment that had daily summaries last month
  const nextMonth = new Date(now.getFullYear(), now.getMonth(), 1);
  const nextMonthStr = nextMonth.toISOString().split('T')[0];

  const equipmentIds = await db('mileage_daily_summary')
    .where('summary_date', '>=', monthStr)
    .where('summary_date', '<', nextMonthStr)
    .distinct('equipment_id')
    .pluck('equipment_id');

  for (const equipmentId of equipmentIds) {
    try {
      await mileageService.computeMonthlySummary(equipmentId, monthStr);
    } catch (err) {
      failed += 1;
      logger.error(`[bouncie-crons] Monthly summary failed for ${equipmentId}: ${err.message}`);
    }
  }

  if (failed) throw new Error(`${failed} vehicle summary(ies) failed`);
  logger.info(`[bouncie-crons] Monthly summary complete: ${equipmentIds.length} vehicle(s)`);
}

/**
 * Initialize all Bouncie mileage cron jobs.
 * Call once at server startup.
 */
function initBouncieMileageCrons() {
  logger.info('[bouncie-crons] Initializing Bouncie mileage cron jobs');

  // ── Daily 1:00 AM ET — Sync the past 3 days' trips + compute daily summaries ──
  cron.schedule('0 1 * * *', async () => {
    logger.info('[bouncie-crons] Daily sync started');

    try {
      await runWithHealth('bouncie-mileage-daily-sync', runDailySync);
    } catch (err) {
      logger.error(`[bouncie-crons] Daily sync error: ${err.message}`);
    }
  }, {
    timezone: 'America/New_York',
  });

  // ── Monthly 1st at 2:00 AM ET — Compute previous month's monthly summary ──
  cron.schedule('0 2 1 * *', async () => {
    logger.info('[bouncie-crons] Monthly summary started');

    try {
      await runWithHealth('bouncie-mileage-monthly-summary', runMonthlySummary);
    } catch (err) {
      logger.error(`[bouncie-crons] Monthly summary error: ${err.message}`);
    }
  }, {
    timezone: 'America/New_York',
  });

  // ── Weekly Sunday 3:00 AM ET — Re-attempt job matching on unmatched trips ──
  cron.schedule('0 3 * * 0', async () => {
    logger.info('[bouncie-crons] Weekly job re-matching started');
    try {
      await runLockedAutoMatch(7, 'Weekly re-matching');
    } catch (err) {
      logger.error(`[bouncie-crons] Weekly re-matching error: ${err.message}`);
    }
  }, {
    timezone: 'America/New_York',
  });

  logger.info('[bouncie-crons] All Bouncie mileage crons registered');
}

module.exports = { initBouncieMileageCrons };
