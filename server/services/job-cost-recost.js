/**
 * Nightly re-cost after the trip link (L11b, GATE_TECH_OPEN_TIME on top of GATE_TECH_COST_RATES).
 *
 * A visit is costed when it is completed. The trip link writes its GPS leg (drive minutes and miles) at
 * 01:40 ET the next night, so the GPS branch of loadDriveLeg (job-costing.js) never reached a real visit's
 * cost. After the trip link has run, this re-costs the visits it just linked, so their drive minutes and
 * miles are the measured ones. Legs first, then costs (scheduler.js runs them in that order).
 *
 * Only a completed visit with a technician whose cost card is in effect on the visit date is re-costed: with
 * no card, costing would not change. A re-cost is cost only: revenue is kept as recorded
 * (keepRecordedRevenue). keepRecordedRevenue keeps the revenue of the visit's service record, so a visit
 * with no single service record (none, or an ambiguous legacy match) or with no revenue written on it is
 * skipped: calculateJobCost would derive its revenue again from today's price or plan and rewrite the
 * ledger (Codex #6901 r1). Such a visit keeps its completion-time cost. calculateJobCost also runs syncCustomerAdAttribution for a completed visit, as the
 * admin recalculation does. Finding: that sync is idempotent. It re-sums the customer's completed job_costs
 * rows under a lock on the primary ad_service_attribution row and rewrites the same funnel fields
 * (completed_revenue, gross_profit, margin, projected LTV, updated_at); it sends nothing and raises nothing,
 * so a second run with unchanged costs writes the same values. With changed costs it moves gross profit to
 * the new truth, which is the point.
 */
const db = require('../models/db');
const logger = require('./logger');
const { dateString, loadVisitRates } = require('./tech-cost-rates');
const { etDayBounds } = require('./visit-gps-context');
const { addETDays, etDateString, etMonthStart } = require('../utils/datetime-et');

const LOG = '[job-cost-recost]';

function gateOn(name) {
  try {
    const gates = require('../config/feature-gates');
    return typeof gates[name] === 'function' && gates[name]() === true;
  } catch {
    return false;
  }
}

/**
 * Re-cost these scheduled services, one after the other. Failures are logged (id and error code only) and
 * do not stop the loop. With dryRun, nothing is costed: `recosted` counts the visits that would be.
 * keepRecordedRevenue 'exact' leaves a written revenue as it is, $0 included.
 * @returns {Promise<{recosted:number, skipped:number, failed:number}>}
 */
async function recostVisits(conn, scheduledServiceIds, { dryRun, keepRecordedRevenue = true } = {}) {
  const { calculateJobCost, resolveServiceRecord } = require('./job-costing');
  const out = { recosted: 0, skipped: 0, failed: 0 };
  const srCols = await conn('service_records').columnInfo().catch(() => ({}));
  for (const id of scheduledServiceIds) {
    try {
      const svc = await conn('scheduled_services').where({ id }).first();
      if (!svc || svc.status !== 'completed' || !svc.technician_id) {
        out.skipped += 1;
        continue;
      }
      // No card in effect (or no rate from it) = costing would not change.
      if (!(await loadVisitRates(conn, svc.technician_id, dateString(svc.scheduled_date)))) {
        out.skipped += 1;
        continue;
      }
      // Revenue is kept only through one service record that has it written (see the header).
      const { record, ambiguous } = await resolveServiceRecord(conn, svc, srCols);
      if (!record || ambiguous || record.revenue == null || !(Number(record.revenue) >= 0)) {
        out.skipped += 1;
        continue;
      }
      if (!dryRun) await calculateJobCost(id, conn, { keepRecordedRevenue });
      out.recosted += 1;
    } catch (err) {
      out.failed += 1;
      logger.warn(`${LOG} visit ${id} failed (${(err && (err.code || err.name)) || 'error'})`);
    }
  }
  return out;
}

/**
 * Money that moved after a visit was costed: a year paid, a bill cut, changed or split later. A finished visit is counted again only when it
 * has no cost row at all (one closed by hand skips the step that writes it), or its row holds another amount, to the cent, than costing would
 * count from its paid year or its bill (number-costs.js). What Margins leaves out plays no part: a record meant to stay incomplete is never
 * written complete, so it would come back every night. The last three months, from BILL_FIRST_FROM (job-costing.js) on.
 * @returns {Promise<{recosted:number, skipped:number, failed:number}>}
 */
async function recountMoney(conn, now) {
  const { BILL_FIRST_FROM, calculateJobCost } = require('./job-costing');
  const out = { recosted: 0, skipped: 0, failed: 0 };
  const [from, to] = [[BILL_FIRST_FROM, etMonthStart(now, -2)].sort().at(-1), etDateString(addETDays(now, -1))];
  if (to < from) return out;
  const done = () => conn('scheduled_services as ss').where('ss.status', 'completed').whereBetween('ss.scheduled_date', [from, to]);
  // An old cost row can name only the visit's record.
  const visitOf = 'COALESCE(jc.scheduled_service_id, sr.scheduled_service_id)';
  const costed = conn('job_costs as jc').leftJoin('service_records as sr', 'sr.id', 'jc.service_record_id').whereRaw(`${visitOf} IS NOT NULL`).select(conn.raw(visitOf));
  const missing = await done().whereNotIn('ss.id', costed).pluck('ss.id');
  const { wrong } = await require('./number-costs').visitsAgainstBills(conn, done().join('job_costs as jc', 'jc.scheduled_service_id', 'ss.id'), 0);
  for (const id of [...missing, ...wrong.map((visit) => visit.id)]) {
    try {
      await calculateJobCost(id, conn, { keepRecordedRevenue: !missing.includes(id) });
      out.recosted += 1;
    } catch (err) {
      out.failed += 1;
      logger.warn(`${LOG} visit ${id} not counted again (${(err && (err.code || err.name)) || 'error'})`);
    }
  }
  return out;
}

/**
 * The nightly run: the visits whose legs sit on the last two ET days, and every leg the trip link wrote tonight.
 * Gate off (either gate) = returns before any query. Throws when any visit failed, after the whole loop,
 * so the job health reads red.
 */
async function recostNightly({ now = new Date(), conn = db } = {}) {
  if (!gateOn('techOpenTimeLive') || !gateOn('techCostRatesLive')) return { skipped: 'gated' };
  const days = require('./trip-link').nightlyDays(now);
  // An older day the link filled tonight is known by its rows' stamp: once linked, lateArrivals no longer finds it.
  const today = new Date(etDayBounds(etDateString(now)).startMs);
  const recent = await conn('visit_gps_legs').whereIn('service_date', days).pluck('scheduled_service_id');
  const older = await conn('visit_gps_legs').whereNotIn('service_date', days).where('computed_at', '>=', today).pluck('scheduled_service_id');
  const counts = await recostVisits(conn, recent);
  // On an older day only the drive is new, so its revenue stands.
  const late = await recostVisits(conn, older, { keepRecordedRevenue: 'exact' });
  const money = await recountMoney(conn, now);
  const result = Object.fromEntries(Object.entries(counts).map(([key, count]) => [key, count + late[key] + money[key]]));
  logger.info(`${LOG} done`, { days, ...result });
  if (result.failed > 0) throw new Error(`${LOG} ${result.failed} visit(s) failed to re-cost`);
  return { days, ...result };
}

module.exports = { recostVisits, recostNightly };
