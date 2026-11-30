/**
 * Monthly Technician Scorecard v2 aggregator (read-only, no routes, no gate).
 *
 * Wires all six Monthly Scorecard v2 parts into one REPEATABLE READ snapshot:
 *   1. callbacks  (25%) — rolling 3-month callbacks per 100 completed non-callback visits
 *   2. arrival    (20%) — calendar month first-stop + 2-hour told-window arrival compliance
 *   3. productUse (20%) — rolling 3-month SiteOne buys vs expected pest protocol use
 *   4. truck      (15%) — calendar month truck check pass rate (equipment_checks until AI photo check)
 *   5. closeout   (10%) — calendar month 2-hour customer report delivery compliance
 *   6. reviews    (10%) — calendar month confirmed Google review count (4+ -> 100, 2-3 -> 50, 0-1 -> 0)
 *
 * Also provides `readSeasonScorecard(technicianId, year)` over the 6 busy-season months
 * (Mar–Aug) to evaluate the $500 flat / 2 paid days off top prize.
 */
const db = require('../models/db');
const calc = require('./tech-scorecard-v2-calc');
const { readSiteOneProductUse } = require('./tech-scorecard-siteone-use');
const { readArrivalOnTime } = require('./tech-scorecard-arrival');
const { readCloseoutInTwoHours } = require('./tech-scorecard-closeout');
const { readTruck } = require('./tech-rewards-scores');
const { techTruckPhotoCheckLive } = require('../config/feature-gates');
const { readTruckPhotoMonthlyScore } = require('./tech-truck-photo-check');
const { PAYOUT_ELIGIBLE_SOURCES } = require('./review-incentives');
const { callbackCreditByTechnician, PERFORMED_OUTCOME_SQL, VISIT_IS_CALLBACK_SQL } = require('./callback-credit');
const { _private: { internalTestVisitSql } } = require('./completion-record-invariants');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SEASON_MONTHS = Object.freeze(['03', '04', '05', '06', '07', '08']);

class MonthlyScorecardError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'MonthlyScorecardError';
    this.code = code;
  }
}

function fail(code, message) {
  throw new MonthlyScorecardError(code, message);
}

function requireTechnician(technicianId) {
  if (typeof technicianId !== 'string' || !UUID_RE.test(technicianId)) {
    fail('INVALID_TECHNICIAN', 'technicianId must be a technician uuid');
  }
  return technicianId.toLowerCase();
}

function requireYear(year) {
  if (!Number.isInteger(year) || year < 2020 || year > 2100) {
    fail('INVALID_YEAR', 'year must be an integer between 2020 and 2100');
  }
  return year;
}

async function readRollingCallbacksPart(technicianId, rollingWin, conn) {
  const visitRow = (await conn.raw(
    `WITH canonical_records AS (
       SELECT DISTINCT ON (COALESCE(sr.scheduled_service_id::text, sr.id::text))
              sr.*,
              COALESCE(sr.scheduled_service_id::text, sr.id::text) AS visit_key
         FROM service_records sr
        WHERE sr.status = 'completed'
        ORDER BY COALESCE(sr.scheduled_service_id::text, sr.id::text), sr.created_at DESC, sr.id DESC
     )
     SELECT COUNT(*)::int AS visits
       FROM canonical_records cr
      WHERE cr.technician_id = ?
        AND NOT ${VISIT_IS_CALLBACK_SQL('cr')}
        AND ${PERFORMED_OUTCOME_SQL('cr')}
        AND NOT (${internalTestVisitSql('cr')})
        AND cr.service_date >= ?::date
        AND cr.service_date <= ?::date`,
    [technicianId, rollingWin.from, rollingWin.to],
  )).rows[0];

  const completedVisits = Number(visitRow?.visits) || 0;
  if (!completedVisits) {
    return { part: { status: 'low_volume' }, detail: { callbacks: 0, completedVisits: 0, window: rollingWin } };
  }

  const credited = await callbackCreditByTechnician(conn, {
    start: rollingWin.from,
    endDate: rollingWin.to,
    distinctVisits: true,
    performedSourcesOnly: true,
    excludeInternalTests: true,
  });
  const callbacks = Number(credited.get(technicianId)) || 0;
  const score = calc.callbackScoreV2({ callbacks, completedVisits });
  return {
    part: { status: 'scored', score },
    detail: { callbacks, completedVisits, window: rollingWin },
  };
}

async function readMonthlyReviewsPart(technicianId, monthWin, conn) {
  const row = (await conn.raw(
    `SELECT COUNT(*)::int AS total
       FROM review_incentive_payouts
      WHERE technician_id = ?
        AND source = ANY(?)
        AND COALESCE(status, '') NOT IN ('voided', 'cancelled', 'rejected', 'reversed')
        AND (COALESCE(earned_at, created_at) AT TIME ZONE 'America/New_York')::date >= ?::date
        AND (COALESCE(earned_at, created_at) AT TIME ZONE 'America/New_York')::date <= ?::date`,
    [technicianId, PAYOUT_ELIGIBLE_SOURCES, monthWin.from, monthWin.to],
  )).rows[0];
  const reviewCount = Number(row?.total) || 0;
  return {
    part: { status: 'scored', score: calc.reviewScoreV2(reviewCount) },
    detail: { reviewCount, window: monthWin },
  };
}

function mapReaderStatus(res) {
  if (!res || res.status === 'low_volume') return { status: 'low_volume' };
  if (res.status === 'owner_missing') return { status: 'owner_missing' };
  return { status: 'scored', score: res.score };
}

async function readTruckPart(technicianId, monthWin, conn) {
  if (typeof techTruckPhotoCheckLive === 'function' && techTruckPhotoCheckLive()) {
    const photoRes = await readTruckPhotoMonthlyScore(technicianId, monthWin, {}, conn);
    return { part: mapReaderStatus(photoRes), detail: photoRes };
  }
  const truckScore = await readTruck(technicianId, monthWin, conn);
  return {
    part: truckScore == null ? { status: 'low_volume' } : { status: 'scored', score: truckScore },
    detail: { score: truckScore, window: monthWin },
  };
}

async function buildMonthlyScorecard(technicianId, yearMonth, opts, conn) {
  const monthWin = calc.monthWindow(yearMonth);
  const rollingWin = calc.rollingThreeMonthWindow(yearMonth);

  // Sequential reads on one transaction connection (pg forbids concurrent queries on one client)
  const callbacksRes = await readRollingCallbacksPart(technicianId, rollingWin, conn);
  const arrivalRes = await readArrivalOnTime(technicianId, monthWin, opts.arrivalOpts || {}, conn);
  const productUseRes = await readSiteOneProductUse(technicianId, rollingWin, opts.productUseOpts || {}, conn);
  const truckRes = await readTruckPart(technicianId, monthWin, conn);
  const closeoutRes = await readCloseoutInTwoHours(technicianId, monthWin, conn);
  const reviewsRes = await readMonthlyReviewsPart(technicianId, monthWin, conn);

  const parts = {
    callbacks: callbacksRes.part,
    arrival: mapReaderStatus(arrivalRes),
    productUse: mapReaderStatus(productUseRes),
    truck: truckRes.part,
    closeout: mapReaderStatus(closeoutRes),
    reviews: reviewsRes.part,
  };

  const weights = opts.weights || calc.MONTHLY_DEFAULT_WEIGHTS;
  const cutLines = opts.cutLines || calc.MONTHLY_DEFAULT_CUT_LINES;
  const safetyCapTriggered = opts.safetyCapTriggered === true;
  const consecutiveGoldPrior = opts.consecutiveGoldPrior || 0;

  const result = calc.monthlyWeightedScore(parts, weights, { cutLines, safetyCapTriggered });
  const bonusCents = result.complete
    ? calc.monthlyBonusCents({ score: result.score, consecutiveGoldPrior, cutLines })
    : 0;

  return {
    technicianId,
    month: yearMonth,
    window: monthWin,
    rollingWindow: rollingWin,
    ...result,
    bonusCents,
    details: {
      callbacks: callbacksRes.detail,
      arrival: arrivalRes,
      productUse: productUseRes,
      truck: truckRes.detail,
      closeout: closeoutRes,
      reviews: reviewsRes.detail,
    },
  };
}

/**
 * Read-only Monthly Scorecard v2 for one technician and month ('YYYY-MM').
 * Runs inside a single REPEATABLE READ read-only transaction when `conn` is the default pool.
 */
async function readMonthlyScorecard(rawTechnicianId, yearMonth, opts = {}, conn = db) {
  const technicianId = requireTechnician(rawTechnicianId);
  calc.monthWindow(yearMonth); // validate YYYY-MM up front
  if (conn === db && typeof db.transaction === 'function') {
    return db.transaction(
      (trx) => buildMonthlyScorecard(technicianId, yearMonth, opts, trx),
      { isolationLevel: 'repeatable read', readOnly: true },
    );
  }
  return buildMonthlyScorecard(technicianId, yearMonth, opts, conn);
}

/**
 * Read-only Busy-Season Scorecard (Mar–Aug of `year`) evaluating the $500 flat / 2 paid days off top prize.
 */
async function readSeasonScorecard(rawTechnicianId, year, opts = {}, conn = db) {
  const technicianId = requireTechnician(rawTechnicianId);
  requireYear(year);
  const initialStreak = opts.consecutiveGoldPrior === undefined ? 0 : opts.consecutiveGoldPrior;
  if (!Number.isInteger(initialStreak) || initialStreak < 0) {
    fail('INVALID_STREAK', 'consecutiveGoldPrior must be a non-negative integer');
  }
  const run = async (tx) => {
    const months = [];
    let consecutiveGold = initialStreak;
    for (const mm of SEASON_MONTHS) {
      const ym = `${year}-${mm}`;
      const monthly = await buildMonthlyScorecard(
        technicianId,
        ym,
        { ...opts, consecutiveGoldPrior: consecutiveGold },
        tx,
      );
      months.push(monthly);
      consecutiveGold = monthly.tier === 'gold' ? consecutiveGold + 1 : 0;
    }
    const monthlyScores = months.map((m) => (m.complete ? m.score : null));
    const topPrize = calc.seasonTopPrize({
      monthlyScores,
      cutLines: opts.cutLines || calc.MONTHLY_DEFAULT_CUT_LINES,
    });
    return { technicianId, year, months, topPrize };
  };

  if (conn === db && typeof db.transaction === 'function') {
    return db.transaction(run, { isolationLevel: 'repeatable read', readOnly: true });
  }
  return run(conn);
}

module.exports = {
  MonthlyScorecardError,
  SEASON_MONTHS,
  readMonthlyScorecard,
  readSeasonScorecard,
};
