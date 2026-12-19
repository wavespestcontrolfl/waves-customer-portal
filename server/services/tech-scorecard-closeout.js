/**
 * 2-hour closeout scorer (Monthly Scorecard v2, PR 5 of 8).
 *
 * Owner ruling 2026-11-27 (tech-scorecard-monthly-ruling + tech-rewards-plan.md):
 *   - 10 points on the monthly scorecard, expressed here on a 0..100 scale.
 *   - A non-exempt completed visit is closed on time when its customer report
 *     delivery proof went out within 2 hours of visit completion (reusing the
 *     single delivery-evidence reader `deliveryEvidenceForRecords` from
 *     `completion-record-invariants.js`).
 *   - Full 100 at >= 97% of non-exempt visits closed within 2 hours; scales
 *     proportionally below 97% (exact BigInt half-up to 2 decimals).
 *   - Any record with unreadable/ambiguous delivery timing returns
 *     `status: 'owner_missing'` (score null) so the tech is never penalized for
 *     a delivery-log gap.
 */
const db = require('../models/db');
const logger = require('./logger');
const { etDateString, validCalendarDate } = require('../utils/datetime-et');
const { deliveryEvidenceForRecords, CLOSEOUT_SLACK_MS } = require('./completion-record-invariants');

const CLOSEOUT_ON_TIME_HOURS = 2;
const CLOSEOUT_ON_TIME_MS = CLOSEOUT_ON_TIME_HOURS * 3600000;
const CLOSEOUT_FULL_PCT = 97;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const CLOSEOUT_COHORT_SQL = `
  WITH canonical_records AS (
    SELECT DISTINCT ON (COALESCE(sr.scheduled_service_id::text, sr.id::text))
           sr.id,
           sr.created_at,
           sr.technician_id,
           sr.service_date
      FROM service_records sr
     WHERE sr.status = 'completed'
       AND sr.report_template_version = 'service_report_v1'
     ORDER BY COALESCE(sr.scheduled_service_id::text, sr.id::text), sr.created_at DESC, sr.id DESC
  )
  SELECT id, created_at
    FROM canonical_records
   WHERE technician_id = ?
     AND service_date >= ?::date AND service_date <= ?::date`;

class TechCloseoutScoreError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'TechCloseoutScoreError';
    this.code = code;
  }
}

function fail(code, message) {
  throw new TechCloseoutScoreError(code, message);
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function requireTechnician(technicianId) {
  if (typeof technicianId !== 'string' || !UUID_RE.test(technicianId)) {
    fail('INVALID_TECHNICIAN', 'technicianId must be a technician uuid');
  }
  return technicianId.toLowerCase();
}

function requireDate(value, code, label) {
  const raw = value instanceof Date && !Number.isNaN(value.getTime()) ? etDateString(value) : value;
  const ok = typeof raw === 'string' ? validCalendarDate(raw) : null;
  if (!ok) fail(code, `${label} must be a valid YYYY-MM-DD date`);
  return ok;
}

function requireWindow(window) {
  if (!isPlainObject(window)) fail('INVALID_WINDOW', 'window must be { from, to }');
  const from = requireDate(window.from, 'INVALID_WINDOW', 'window.from');
  const to = requireDate(window.to, 'INVALID_WINDOW', 'window.to');
  if (from > to) fail('INVALID_WINDOW', 'window.from must not be after window.to');
  return { from, to };
}

function divideRoundHalfUp(num, den) {
  return (num * 2n + den) / (den * 2n);
}

function classifyInterval({ from, to }, start, end) {
  if (to.getTime() < start) return 'before';
  if (from.getTime() > end) return 'after';
  return from.getTime() >= start && to.getTime() <= end ? 'inside' : 'overlap';
}

/**
 * Pure scorer: onTimeCount / owedCount -> 0..100 (2 decimals), full 100 at >= 97%.
 */
function scoreCloseoutRate(onTimeCount, owedCount) {
  if (!Number.isInteger(onTimeCount) || onTimeCount < 0) {
    fail('INVALID_COUNT', 'onTimeCount must be a non-negative integer');
  }
  if (!Number.isInteger(owedCount) || owedCount < 0 || onTimeCount > owedCount) {
    fail('INVALID_COUNT', 'owedCount must be an integer >= onTimeCount');
  }
  if (owedCount === 0) return null;
  const onTimeBig = BigInt(onTimeCount);
  const owedBig = BigInt(owedCount);
  if (onTimeBig * 100n >= BigInt(CLOSEOUT_FULL_PCT) * owedBig) return 100;
  // scoreHundredths = 10000 * 100 * onTime / (97 * owed), rounded half-up once
  return Number(divideRoundHalfUp(10000n * 100n * onTimeBig, BigInt(CLOSEOUT_FULL_PCT) * owedBig)) / 100;
}

function evaluateCloseoutRow(row, found, cutoffMs) {
  const completedMs = (found.completedAt || new Date(row.created_at)).getTime();
  if (cutoffMs != null && completedMs > cutoffMs) return 'skip';
  const deadline = completedMs + CLOSEOUT_ON_TIME_MS;
  const end = cutoffMs != null ? Math.min(deadline, cutoffMs) : deadline;
  const start = completedMs - CLOSEOUT_SLACK_MS;
  const eligible = found.sendTimes.map((at) => at.getTime()).filter((ms) => ms >= start && (cutoffMs == null || ms <= cutoffMs));
  const intervals = found.deliveredIntervals.filter((i) => cutoffMs == null || i.from.getTime() <= cutoffMs).map((i) => classifyInterval(i, start, end));
  if (eligible.some((ms) => ms <= end) || intervals.includes('inside')) return 'on_time';
  return found.confirmedWithoutTime || intervals.includes('overlap') ? 'ambiguous' : 'late';
}

/**
 * Read-only DB reader: scores 2-hour closeout compliance for `technicianId` in `{ from, to }`.
 */
async function readCloseoutInTwoHours(rawTechnicianId, window, conn = db, opts = {}) {
  const technicianId = requireTechnician(rawTechnicianId);
  const { from, to } = requireWindow(window);
  const cutoffRaw = opts?.cutoffAt ? Date.parse(opts.cutoffAt) : NaN;
  const cutoffMs = Number.isFinite(cutoffRaw) ? cutoffRaw : null;
  const { rows } = await conn.raw(CLOSEOUT_COHORT_SQL, [technicianId, from, to]);
  if (!rows.length) {
    return { technicianId, window: { from, to }, status: 'low_volume', score: null, onTime: 0, owed: 0 };
  }

  const evidence = await deliveryEvidenceForRecords(rows.map((r) => r.id), conn);
  let owed = 0;
  let onTime = 0;

  for (const row of rows) {
    const found = evidence.get(String(row.id).toLowerCase());
    if (!found || found.exempt) continue;
    const verdict = evaluateCloseoutRow(row, found, cutoffMs);
    if (verdict === 'skip') continue;
    owed += 1;
    if (verdict === 'on_time') {
      onTime += 1;
    } else if (verdict === 'ambiguous') {
      logger.warn('[tech-scorecard-closeout] returned owner_missing due to unreadable/ambiguous delivery timing');
      return { technicianId, window: { from, to }, status: 'owner_missing', reason: 'ambiguous_delivery_timing', score: null, onTime, owed };
    }
  }

  if (!owed) {
    return { technicianId, window: { from, to }, status: 'low_volume', score: null, onTime: 0, owed: 0 };
  }

  return {
    technicianId,
    window: { from, to },
    status: 'scored',
    score: scoreCloseoutRate(onTime, owed),
    onTime,
    owed,
  };
}

module.exports = {
  TechCloseoutScoreError,
  CLOSEOUT_ON_TIME_HOURS,
  CLOSEOUT_FULL_PCT,
  scoreCloseoutRate,
  readCloseoutInTwoHours,
};
