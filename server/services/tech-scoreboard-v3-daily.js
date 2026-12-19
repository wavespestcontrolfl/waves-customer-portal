'use strict';

/**
 * Lean Scoreboard v3 read-only snapshot builders (owner ruling 2026-12-18 "ok do your picks"):
 * 3 Daily Rings (pausing at clock-out, 29 CFR §785.11-.13; day-of cancel exemption),
 * Planned-Week Pace Bar (4-shift stable bar; strict plan-count price privacy — zero dollar figures),
 * Dynamic Sales Ladder snapshot + 80+ quality gate, and Paid-to-the-Cent Friday proof (zero customer PII).
 */
const { readWeekShareSummary } = require('./production-share');
const { readTechnicianLadderSnapshot, QUALITY_GATE_MIN_SCORE } = require('./dynamic-sales-ladder');
const { readArrivalOnTime } = require('./tech-scorecard-arrival');
const { readCloseoutInTwoHours } = require('./tech-scorecard-closeout');
const v2Calc = require('./tech-scorecard-v2-calc');
const { SOURCE_TYPE: COMMISSION_SOURCE_TYPE } = require('./payroll-commission');
const { PayrollError } = require('./payroll-w4');
const { STAFF_WORK_DATE_SQL, staffWeekStartForWorkDate } = require('../utils/staff-time-work-date');

const EXEMPT_CANCEL_STATUSES = new Set(['cancelled', 'rescheduled', 'skipped', 'no_show']);
const CATEGORY_LABELS = Object.freeze({
  pest: 'Pest plan', mosquito: 'Mosquito plan', lawn: 'Lawn plan', commercial: 'Commercial plan', one_time: 'One-time job',
});
const toInt = (val) => Math.max(0, Math.round(Number(val) || 0));
const ringPct = (done, target) => (target > 0 ? Math.min(100, Math.round((done * 100) / target)) : null);

function summarizeRouteStops(rows) {
  const byStop = new Map();
  for (const row of rows) {
    const key = String(row.visit_id || row.id);
    byStop.set(key, [...(byStop.get(key) || []), String(row.status || '').toLowerCase()]);
  }
  let eligible = 0; let completed = 0; let cancelledExempt = 0; let activeEnRoute = false;
  for (const statuses of byStop.values()) {
    const active = statuses.filter((s) => !EXEMPT_CANCEL_STATUSES.has(s));
    if (!active.length) { cancelledExempt += 1; continue; }
    eligible += 1;
    if (active.every((s) => s === 'completed')) completed += 1;
    if (active.includes('en_route')) activeEnRoute = true;
  }
  return { eligible, completed, cancelledExempt, activeEnRoute };
}

function resolveClockStatus(shiftRows) {
  if (shiftRows.some((r) => r.status === 'active')) return 'clocked_in';
  return shiftRows.length > 0 ? 'paused_clocked_out' : 'off_duty';
}

function buildQualityRing(arrival, completedStops) {
  const measured = toInt(arrival?.measuredStops);
  const onTime = toInt(arrival?.onTimeStops);
  if (measured > 0) return { done: onTime, target: measured, pct: ringPct(onTime, measured), status: 'measured' };
  return completedStops > 0 ? { done: completedStops, target: completedStops, pct: 100, status: 'verified' } : { done: 0, target: 0, pct: null, status: 'ready' };
}

function buildCareRing(closeout) {
  const owed = toInt(closeout?.owed);
  if (closeout?.status === 'owner_missing') return { done: owed, target: owed, pct: 100, status: 'owner_missing' };
  const onTime = toInt(closeout?.onTime);
  return { done: onTime, target: owed, pct: ringPct(onTime, owed), status: owed > 0 ? 'measured' : 'ready' };
}

async function readDailyRings(conn, technicianId, today) {
  const stopRows = await conn('scheduled_services').where({ technician_id: technicianId, scheduled_date: today }).select('id', 'visit_id', 'status');
  const shiftRows = await conn('time_entries')
    .where({ technician_id: technicianId, entry_type: 'shift' }).whereNot({ status: 'voided' })
    .where(function todayOrActive() { this.where({ status: 'active' }).orWhereRaw(`${STAFF_WORK_DATE_SQL} = ?::date`, [today]); })
    .select('id', 'status');
  const arrival = await readArrivalOnTime(technicianId, { from: today, to: today }, {}, conn);
  const closeout = await readCloseoutInTwoHours(technicianId, { from: today, to: today }, conn);
  const stops = summarizeRouteStops(stopRows);
  const clockStatus = resolveClockStatus(shiftRows);
  const route = { done: stops.completed, target: stops.eligible, pct: ringPct(stops.completed, stops.eligible), cancelledExemptCount: stops.cancelledExempt };
  const quality = buildQualityRing(arrival, stops.completed);
  const care = buildCareRing(closeout);
  const perfectDay = stops.eligible > 0 && route.pct === 100 && (quality.pct == null || quality.pct === 100) && (care.pct == null || care.pct === 100);
  return { date: today, clockStatus, pausedAtClockOut: clockStatus === 'paused_clocked_out', drivingNow: stops.activeEnRoute, perfectDay, route, quality, care };
}

function paceBandOf(summary, pacePct) {
  if (!summary || !summary.configured || summary.recordedNoProductionShare) return 'not_configured';
  if (!summary.shifts) return 'off_shift';
  if (summary.creditedCents > summary.barCents && summary.barCents > 0) return 'above_bar';
  return pacePct != null && pacePct >= 85 ? 'on_pace' : 'building';
}

async function readWeeklyPaceSummary(conn, technicianId, today) {
  const weekStart = staffWeekStartForWorkDate(today);
  const fallback = { weekStart, weekEnd: null, configured: false, shiftsWorked: 0, barShifts: 0, fourDayBarProtected: false, pacePct: null, paceBand: 'not_configured', aboveBar: false };
  try {
    const summary = await readWeekShareSummary(technicianId, weekStart, conn);
    const pacePct = summary.configured && summary.barCents > 0 ? Math.min(200, Math.round((summary.creditedCents * 100) / summary.barCents)) : null;
    // Price privacy lock (owner rulings Nov 4 / Dec 18): broad pace & shift counts only, never dollar bars or stop revenue.
    return {
      weekStart: summary.weekStart, weekEnd: summary.weekEnd,
      configured: Boolean(summary.configured && !summary.recordedNoProductionShare),
      shiftsWorked: toInt(summary.shifts), barShifts: toInt(summary.barShifts),
      fourDayBarProtected: toInt(summary.shifts) > toInt(summary.barShifts),
      pacePct, paceBand: paceBandOf(summary, pacePct),
      aboveBar: Boolean(summary.configured && summary.barCents > 0 && summary.creditedCents > summary.barCents),
    };
  } catch (err) {
    if (err instanceof PayrollError) return fallback;
    throw err;
  }
}

function formatFinalizedCheck(row) {
  if (!row) return null;
  return {
    weekStart: row.week_start, payDate: row.pay_date,
    grossCents: Number(row.gross_cents) || 0, regularPayCents: Number(row.regular_pay_cents) || 0,
    overtimePayCents: Number(row.overtime_pay_cents) || 0, commissionCents: Number(row.commission_cents) || 0,
    reviewBonusCents: Number(row.review_bonus_cents) || 0, productionShareCents: Number(row.production_share_cents) || 0,
    techRewardsCents: Number(row.tech_rewards_cents) || 0, netCents: Number(row.net_cents) || 0,
  };
}

async function readFridayPayProof(conn, technicianId, today, clockStatus) {
  const latestCheck = await conn('payroll_checks as c').join('payroll_runs as r', 'r.id', 'c.run_id')
    .where({ 'c.technician_id': technicianId, 'c.status': 'finalized', 'r.status': 'finalized' }).where('c.pay_date', '<=', today)
    .orderBy([{ column: 'c.pay_date', order: 'desc' }, { column: 'c.week_start', order: 'desc' }])
    .first(
      conn.raw("to_char(c.week_start, 'YYYY-MM-DD') as week_start"), conn.raw("to_char(c.pay_date, 'YYYY-MM-DD') as pay_date"),
      'c.gross_cents', 'c.regular_pay_cents', 'c.overtime_pay_cents', 'c.commission_cents',
      'c.review_bonus_cents', 'c.production_share_cents', 'c.tech_rewards_cents', 'c.net_cents',
    );
  // Own sold-plan commission proof only: zero customers table join, zero customer PII.
  const entries = await conn('commission_entries as n')
    .join('commission_sales as s', 's.id', 'n.sale_id').leftJoin('commission_plan_events as pe', 'pe.sale_id', 's.id')
    .where({ 's.technician_id': technicianId, 'n.technician_id': technicianId }).where('n.payment_on', '<=', today)
    .orderBy([{ column: 'n.payment_on', order: 'desc' }, { column: 'n.id', order: 'desc' }]).limit(10)
    .select(
      'n.id', conn.raw("to_char(n.payment_on, 'YYYY-MM-DD') as payment_on"), conn.raw("to_char(s.accepted_on, 'YYYY-MM-DD') as accepted_on"),
      's.rate_bps', 'pe.service_category', 'pe.locked_rate_bps', 'n.counted_cents', 'n.commission_cents', 'n.refund_counted_cents',
    );
  const entryIds = entries.map((e) => String(e.id).toLowerCase());
  const paidRows = entryIds.length
    ? await conn('payroll_pay_lines').where({ technician_id: technicianId, source_type: COMMISSION_SOURCE_TYPE, status: 'paid' })
      .whereRaw("lower(split_part(source_id, ':', 1)) = ANY(?::text[])", [entryIds])
      .select(conn.raw("lower(split_part(source_id, ':', 1)) as entry_id"), conn.raw('SUM(amount_cents)::bigint as paid_cents'))
      .groupByRaw("lower(split_part(source_id, ':', 1))")
    : [];
  const paidMap = new Map(paidRows.map((r) => [r.entry_id, Number(r.paid_cents) || 0]));
  return {
    routeOpen: clockStatus === 'clocked_in',
    latestCheck: formatFinalizedCheck(latestCheck),
    ownSoldPlanLines: entries.map((e) => {
      const paidCents = paidMap.get(String(e.id).toLowerCase()) || 0;
      const commCents = Number(e.commission_cents) || 0;
      const refundCountedCents = Number(e.refund_counted_cents) || 0;
      const status = commCents === 0 && refundCountedCents > 0 ? 'refunded' : (paidCents >= commCents && commCents > 0 ? 'paid' : 'open');
      return {
        id: e.id, paymentOn: e.payment_on, acceptedOn: e.accepted_on,
        planLabel: CATEGORY_LABELS[String(e.service_category || '').toLowerCase()] || 'Sold plan',
        rateBps: Number(e.locked_rate_bps || e.rate_bps) || 1000,
        countedCents: Number(e.counted_cents) || 0, commissionCents: commCents, refundCountedCents, status,
      };
    }),
  };
}

async function readLeanV3Snapshot(conn, technicianId, { today, asOfDate, isCurrentMonth = true, priorMonthScore, priorMonthComplete, currentMonthScore }) {
  const dailyRings = isCurrentMonth ? await readDailyRings(conn, technicianId, today) : null;
  const weeklyPace = isCurrentMonth ? await readWeeklyPaceSummary(conn, technicianId, today) : null;
  const ladder = await readTechnicianLadderSnapshot(technicianId, { asOfDate: asOfDate || today, todayDate: today }, conn);
  const fridayPay = await readFridayPayProof(conn, technicianId, today, dailyRings?.clockStatus || 'off_duty');
  const qualityGateMet = !priorMonthComplete || priorMonthScore == null || Number(priorMonthScore) >= QUALITY_GATE_MIN_SCORE;
  return {
    dailyRings, weeklyPace, fridayPay,
    salesLadder: { ...ladder, qualityGateMinScore: QUALITY_GATE_MIN_SCORE, qualityGateMet, currentMonthScore: currentMonthScore ?? null },
  };
}

async function readLeanV3ForScoreboard(conn, technicianId, { targetMonth, currentMonth, today, monthlyRaw, getMonth }) {
  const isCurrentMonth = targetMonth === currentMonth;
  const priorMonthRaw = await getMonth(v2Calc.previousYearMonth(targetMonth));
  return readLeanV3Snapshot(conn, technicianId, {
    today, asOfDate: isCurrentMonth ? today : v2Calc.monthWindow(targetMonth).to, isCurrentMonth,
    priorMonthScore: priorMonthRaw.complete ? priorMonthRaw.score : null,
    priorMonthComplete: Boolean(priorMonthRaw.complete),
    currentMonthScore: monthlyRaw.complete ? monthlyRaw.score : null,
  });
}

module.exports = {
  readLeanV3Snapshot, readLeanV3ForScoreboard, readDailyRings, readWeeklyPaceSummary, readFridayPayProof,
  __private: { summarizeRouteStops, resolveClockStatus, paceBandOf, buildQualityRing, buildCareRing },
};
