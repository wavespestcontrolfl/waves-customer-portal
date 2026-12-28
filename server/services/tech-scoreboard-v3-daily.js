'use strict';

/**
 * Lean Scoreboard v3 read-only snapshot builders (owner ruling 2026-12-18 "ok do your picks"):
 * 3 Daily Rings (pausing & freezing at clock-out, 29 CFR §785.11-.13; cancelled-stop exemption),
 * Planned-Week Pace Bar (4-shift per_shift protection; strict plan-count price privacy — zero dollar figures),
 * Dynamic Sales Ladder snapshot via authoritative rate resolver, and Paid-to-the-Cent Friday proof (the technician's own
 * paycheck lines name the customer of their own sales, owner 2026-12-28; the owner's sold-plan proof names none).
 */
const { readWeekShareSummary, MAX_PER_SHIFT_BAR_SHIFTS } = require('./production-share');
const { whereFieldIdle, readFieldPauseReason } = require('./tech-field-activity');
const { LADDER_TIERS, OFFER_V11_EFFECTIVE_ON, readTechnicianLadderSnapshot, QUALITY_GATE_MIN_SCORE, STARTER_FLOOR_BPS, darkFloorBpsForDate, resolveCommissionRateBps, newHireGrace, paysTwoRates } = require('./dynamic-sales-ladder');
const { readArrivalOnTime } = require('./tech-scorecard-arrival');
const { readCloseoutInTwoHours } = require('./tech-scorecard-closeout');
const v2Calc = require('./tech-scorecard-v2-calc');
const { SOURCE_TYPE: COMMISSION_SOURCE_TYPE } = require('./payroll-commission');
const { loadMilestonePlanEvents, buildMilestoneEntries } = require('./payroll-commission-milestones');
const { loadEmploymentStateByTech } = require('./technician-employment-periods');
const { PayrollError } = require('./payroll-w4');
const { readCheckLines, planLabelOf } = require('./tech-scoreboard-pay-lines');
const { STAFF_WORK_DATE_SQL, staffWeekStartForWorkDate } = require('../utils/staff-time-work-date');

const EXEMPT_CANCEL_STATUSES = new Set(['cancelled']);
const toInt = (val) => Math.max(0, Math.round(Number(val) || 0));
const ringPct = (done, target) => (target > 0 ? Math.min(100, Math.round((done * 100) / target)) : null);
const toMs = (val) => { const t = val ? Date.parse(val) : NaN; return Number.isFinite(t) ? t : null; };

function effectiveRowStatusAt(row, cutoffMs) {
  const status = String(row.status || '').toLowerCase();
  if (cutoffMs == null || (status !== 'completed' && !EXEMPT_CANCEL_STATUSES.has(status))) return status;
  const at = status === 'completed' ? (toMs(row.completed_at) ?? toMs(row.updated_at)) : toMs(row.updated_at);
  return at != null && at > cutoffMs ? 'confirmed' : status;
}

const clockMin = (v) => {
  const m = /^(\d{1,2}):(\d{2})/.exec(String(v || '').trim());
  return m && +m[1] < 24 && +m[2] < 60 ? +m[1] * 60 + +m[2] : null;
};
function sameDriveway(a, b) {
  if (a.visit_id || b.visit_id || !a.customer_id || !a.property_id) return false;
  if (String(a.customer_id) !== String(b.customer_id) || String(a.property_id) !== String(b.property_id)) return false;
  const ma = clockMin(a.window_start); const mb = clockMin(b.window_start);
  return ma != null && mb != null && Math.abs(ma - mb) <= 120;
}
function groupRouteRows(rows) {
  const buckets = []; const byVisit = new Map();
  for (const r of rows) {
    const k = r.visit_id ? String(r.visit_id) : null;
    const match = k ? byVisit.get(k) : buckets.find((b) => !b.visit && b.members.every((x) => sameDriveway(x, r)));
    if (match) { match.members.push(r); continue; }
    const b = { visit: Boolean(k), members: [r] };
    if (k) byVisit.set(k, b);
    buckets.push(b);
  }
  return buckets;
}

function summarizeRouteStops(rows, cutoffMs = null) {
  let eligible = 0; let completed = 0; let cancelledExempt = 0;
  for (const { members } of groupRouteRows(rows)) {
    const active = members.map((r) => effectiveRowStatusAt(r, cutoffMs)).filter((s) => !EXEMPT_CANCEL_STATUSES.has(s));
    if (!active.length) { cancelledExempt += 1; continue; }
    eligible += 1;
    if (active.every((s) => s === 'completed')) completed += 1;
  }
  return { eligible, completed, cancelledExempt };
}

function resolveClockState(shiftRows) {
  if (shiftRows.some((r) => r.status === 'active')) return { clockStatus: 'clocked_in', pausedAt: null, pausedAtMs: null };
  if (!shiftRows.length) return { clockStatus: 'off_duty', pausedAt: null, pausedAtMs: null };
  let maxMs = null;
  for (const row of shiftRows) {
    const ms = toMs(row.clock_out);
    if (ms != null && (maxMs == null || ms > maxMs)) maxMs = ms;
  }
  return { clockStatus: 'paused_clocked_out', pausedAt: maxMs != null ? new Date(maxMs).toISOString() : null, pausedAtMs: maxMs };
}

function buildQualityRing(arrival) {
  const measured = toInt(arrival?.measuredStops);
  const onTime = toInt(arrival?.onTimeStops);
  if (measured > 0) return { done: onTime, target: measured, pct: ringPct(onTime, measured), status: 'measured' };
  return { done: 0, target: 0, pct: null, status: 'unmeasured' };
}

function buildCareRing(closeout) {
  const owed = toInt(closeout?.owed);
  if (closeout?.status === 'owner_missing') return { done: owed, target: owed, pct: 100, status: 'owner_missing' };
  const onTime = toInt(closeout?.onTime);
  return { done: onTime, target: owed, pct: ringPct(onTime, owed), status: owed > 0 ? 'measured' : 'ready' };
}

function isPerfectDay(route, quality, care) {
  return quality.status === 'measured' && care.status === 'measured'
    && [route, quality, care].every(({ done, target }) => target > 0 && done === target);
}

async function readDailyRings(conn, technicianId, today) {
  const stopRows = await conn('scheduled_services').where({ technician_id: technicianId, scheduled_date: today }).select('id', 'visit_id', 'customer_id', 'property_id', 'window_start', 'status', 'completed_at', 'updated_at');
  const shiftRows = await conn('time_entries').where({ technician_id: technicianId, entry_type: 'shift' }).whereNot({ status: 'voided' })
    .where(function todayOrActive() { this.where({ status: 'active' }).orWhereRaw(`${STAFF_WORK_DATE_SQL} = ?::date`, [today]); }).select('id', 'status', 'clock_out');
  const { clockStatus, pausedAt, pausedAtMs } = resolveClockState(shiftRows);
  const arrival = await readArrivalOnTime(technicianId, { from: today, to: today }, { cutoffAt: pausedAt }, conn);
  const closeout = await readCloseoutInTwoHours(technicianId, { from: today, to: today }, conn, { cutoffAt: pausedAt });
  const stops = summarizeRouteStops(stopRows, pausedAtMs);
  const route = { done: stops.completed, target: stops.eligible, pct: ringPct(stops.completed, stops.eligible), cancelledExemptCount: stops.cancelledExempt };
  const quality = buildQualityRing(arrival);
  const care = buildCareRing(closeout);
  const perfectDay = isPerfectDay(route, quality, care);
  return { date: today, clockStatus, pausedAtClockOut: clockStatus === 'paused_clocked_out', pausedAt, perfectDay, route, quality, care };
}

function paceBandOf(summary, pacePct) {
  if (!summary || !summary.configured || summary.recordedNoProductionShare) return 'not_configured';
  if (!summary.shifts) return 'off_shift';
  if (summary.creditedCents > summary.barCents && summary.barCents > 0) return 'above_bar';
  return pacePct != null && pacePct >= 85 ? 'on_pace' : 'building';
}

async function readWeeklyPaceSummary(conn, technicianId, today) {
  const weekStart = staffWeekStartForWorkDate(today);
  const fallback = { weekStart, weekEnd: null, configured: false, barType: null, shiftsWorked: 0, barShifts: 0, fourDayBarProtected: false, pacePct: null, paceBand: 'not_configured', aboveBar: false };
  try {
    const summary = await readWeekShareSummary(technicianId, weekStart, conn);
    const pacePct = summary.configured && summary.barCents > 0 ? Math.min(200, Math.round((summary.creditedCents * 100) / summary.barCents)) : null;
    const shiftsWorked = toInt(summary.shifts);
    // Price privacy lock (owner rulings Nov 4 / Dec 18): broad pace & shift counts only, never dollar bars or stop revenue.
    return { weekStart: summary.weekStart, weekEnd: summary.weekEnd, configured: Boolean(summary.configured && !summary.recordedNoProductionShare), barType: summary.barType || null, shiftsWorked, barShifts: toInt(summary.barShifts), fourDayBarProtected: summary.barType === 'per_shift' && shiftsWorked > MAX_PER_SHIFT_BAR_SHIFTS, pacePct, paceBand: paceBandOf(summary, pacePct), aboveBar: Boolean(summary.configured && summary.barCents > 0 && summary.creditedCents > summary.barCents) };
  } catch (err) { if (err instanceof PayrollError) return fallback; throw err; }
}

// What payroll stored on the check: the figures its amounts open into.
const CHECK_FIGURES = Object.freeze({
  regular_minutes: 'regularMinutes',
  overtime_minutes: 'overtimeMinutes',
  pto_pay_cents: 'ptoPayCents',
  holiday_pay_cents: 'holidayPayCents',
  minimum_week_pay_cents: 'minimumWeekPayCents',
  holiday_work_premium_cents: 'holidayWorkPremiumCents',
  health_allowance_cents: 'healthAllowanceCents',
  line_overtime_premium_cents: 'lineOvertimePremiumCents',
  federal_income_tax_cents: 'federalIncomeTaxCents',
  social_security_cents: 'socialSecurityCents',
  medicare_cents: 'medicareCents',
  additional_medicare_cents: 'additionalMedicareCents',
  simple_deferral_cents: 'simpleDeferralCents',
});

function formatFinalizedCheck(row, payLines) {
  if (!row) return null;
  const figures = Object.fromEntries(Object.entries(CHECK_FIGURES).map(([column, name]) => [name, Number(row[column]) || 0]));
  return { ...figures, hourlyRateCents: Math.round(Number(row.hourly_rate) * 100) || 0, payLines, weekStart: row.week_start, payDate: row.pay_date, grossCents: Number(row.gross_cents) || 0, regularPayCents: Number(row.regular_pay_cents) || 0, overtimePayCents: Number(row.overtime_pay_cents) || 0, commissionCents: Number(row.commission_cents) || 0, reviewBonusCents: Number(row.review_bonus_cents) || 0, productionShareCents: Number(row.production_share_cents) || 0, techRewardsCents: Number(row.tech_rewards_cents) || 0, netCents: Number(row.net_cents) || 0 };
}

function classifyCommissionSettlements(entries, paidByEntry) {
  const newestFirst = [...entries].sort((a, b) => (a.payment_on === b.payment_on ? (String(a.id) < String(b.id) ? -1 : 1) : (a.payment_on < b.payment_on ? 1 : -1)));
  const totalEarned = newestFirst.reduce((sum, e) => sum + (Number(e.commission_cents) || 0), 0);
  let totalPaid = 0;
  for (const cents of paidByEntry.values()) totalPaid += cents;
  let due = Math.max(0, totalEarned - totalPaid);
  return newestFirst.map((e) => {
    const commCents = Number(e.commission_cents) || 0;
    const refundCountedCents = Number(e.refund_counted_cents) || 0;
    const paidCents = paidByEntry.get(String(e.id).toLowerCase()) || 0;
    const remaining = Math.max(0, commCents - paidCents);
    const openCents = Math.min(remaining, due);
    due -= openCents;
    const offsetSettledCents = remaining - openCents;
    const status = commCents === 0 && refundCountedCents > 0 ? 'refunded' : (openCents > 0 ? 'open' : (offsetSettledCents > 0 ? 'offset_settled' : 'paid'));
    return { id: e.id, paymentOn: e.payment_on, acceptedOn: e.accepted_on, planLabel: planLabelOf(e.service_category), basisType: e.basis_type || 'collected', milestoneLabel: e.milestone_label || null, rateBps: Number(e.rate_bps) || STARTER_FLOOR_BPS, mixedRate: paysTwoRates(e.rate_bps, e.flat_value_cents), countedCents: Number(e.counted_cents) || 0, commissionCents: commCents, refundCountedCents, paidCents, openCents, offsetSettledCents, status };
    // A one-time sale still waiting for its check or its job has earned nothing yet, so there is nothing to show.
  }).filter((line) => line.commissionCents || line.refundCountedCents || line.paidCents);
}

async function readFridayPayProof(conn, technicianId, today, clockStatus) {
  const latestCheck = await conn('payroll_checks as c').join('payroll_runs as r', 'r.id', 'c.run_id')
    .where({ 'c.technician_id': technicianId, 'c.status': 'finalized', 'r.status': 'finalized' }).where('c.pay_date', '<=', today)
    .orderBy([{ column: 'c.pay_date', order: 'desc' }, { column: 'c.week_start', order: 'desc' }])
    .first(conn.raw("to_char(c.week_start, 'YYYY-MM-DD') as week_start"), conn.raw("to_char(c.pay_date, 'YYYY-MM-DD') as pay_date"), 'c.gross_cents', 'c.regular_pay_cents', 'c.overtime_pay_cents', 'c.commission_cents', 'c.review_bonus_cents', 'c.production_share_cents', 'c.tech_rewards_cents', 'c.net_cents', 'c.id', 'c.hourly_rate', ...Object.keys(CHECK_FIGURES).map((column) => `c.${column}`));
  const checkLines = latestCheck ? await readCheckLines(conn, technicianId, latestCheck.id) : [];
  // The owner's sold-plan commission proof: zero customers join, authoritative payroll rate & refund-offset settlement mirror of desiredLines
  // (includes both invoice-based commission_entries and Offer v11 2-half recurring milestone entries).
  const entries = await conn('commission_entries as n').join('commission_sales as s', 's.id', 'n.sale_id').leftJoin('commission_plan_events as pe', 'pe.sale_id', 's.id')
    .where({ 's.technician_id': technicianId, 'n.technician_id': technicianId }).where('n.payment_on', '<=', today)
    .select('n.id', conn.raw("to_char(n.payment_on, 'YYYY-MM-DD') as payment_on"), conn.raw("to_char(s.accepted_on, 'YYYY-MM-DD') as accepted_on"), 's.rate_bps', 'pe.service_category', 'n.counted_cents', 'n.commission_cents', 'n.refund_counted_cents');
  const milestoneEvents = await loadMilestonePlanEvents(conn, today, { technicianId, includeCustomer: false });
  const employmentByTech = milestoneEvents.length ? await loadEmploymentStateByTech(conn, [technicianId]) : new Map();
  const allEntries = [...entries, ...buildMilestoneEntries(milestoneEvents, employmentByTech, today)];
  const entryIds = allEntries.map((e) => String(e.id).toLowerCase());
  const paidRows = entryIds.length ? await conn('payroll_pay_lines').where({ technician_id: technicianId, source_type: COMMISSION_SOURCE_TYPE, status: 'paid' })
    .whereRaw("lower(split_part(source_id, ':', 1)) = ANY(?::text[])", [entryIds])
    .select(conn.raw("lower(split_part(source_id, ':', 1)) as entry_id"), conn.raw('SUM(amount_cents)::bigint as paid_cents')).groupByRaw("lower(split_part(source_id, ':', 1))") : [];
  const paidMap = new Map(paidRows.map((r) => [r.entry_id, Number(r.paid_cents) || 0]));
  return { routeOpen: clockStatus === 'clocked_in', latestCheck: formatFinalizedCheck(latestCheck, checkLines), ownSoldPlanLines: classifyCommissionSettlements(allEntries, paidMap).slice(0, 10) };
}

// Resolve each count band with the same rate rules used at acceptance. The client
// can vary the plan count without submitting customer values or changing payroll.
function salesSnapshot(ladder, { asOfDate, priorMonthQualityScore, isNewHireGrace, currentMonthScore }) {
  const options = { asOfDate, priorMonthQualityScore, isNewHireGrace, serviceCategory: 'pest', isRecurring: true };
  const resolve = (effectivePlans90d) => resolveCommissionRateBps({ ...options, effectivePlans90d });
  const effective = (rate) => ladder.gateEnabled ? rate : { rateBps: darkFloorBpsForDate(asOfDate), cappedBy: 'gate_dark' };
  const preview = resolve(ladder.effectivePlans90d);
  const live = effective(preview);
  const rateExamples = asOfDate < OFFER_V11_EFFECTIVE_ON ? [] : LADDER_TIERS.map(({ label, minPlans, maxPlans, rateBps }) => ({
    label, minPlans: Math.max(1, minPlans), maxPlans, rateBps, appliedBps: effective(resolve(Math.max(1, minPlans))).rateBps,
  }));
  return {
    ...ladder, rateExamples, isNewHireGrace,
    hasLadderEvents: (ladder.activePlans90d + ladder.earlyCancels90d + ladder.exemptCancels90d) > 0,
    effectiveRateBps: live.rateBps, effectiveCappedBy: live.cappedBy, previewRateBps: preview.rateBps,
    pilotActive: preview.cappedBy !== 'pilot_ended', qualityGateMinScore: QUALITY_GATE_MIN_SCORE,
    qualityGateMet: !preview.qualityFloorApplied, currentMonthScore: currentMonthScore ?? null,
  };
}

// What a plan was sold for (ownSoldPlanLines) stays with the owner. The technician's own sales, with the customer and the
// commission, are the pay lines (tech-scoreboard-pay-lines.js).
const personalProof = ({ latestCheck, routeOpen }) => ({ latestCheck, routeOpen });

async function readLeanV3Snapshot(conn, technicianId, options) {
  const { today, asOfDate, isCurrentMonth = true, now = new Date(), includeAdminNotes } = options;
  const effectiveAsOf = asOfDate || today;
  const dailyRings = isCurrentMonth ? await readDailyRings(conn, technicianId, today) : null;
  const weeklyPace = isCurrentMonth ? await readWeeklyPaceSummary(conn, technicianId, today) : null;
  const ladder = await readTechnicianLadderSnapshot(technicianId, { asOfDate: effectiveAsOf, todayDate: today }, conn);
  const fridayPay = await readFridayPayProof(conn, technicianId, today, dailyRings?.clockStatus || 'off_duty');
  const idle = await conn('technicians').where({ id: technicianId }).modify(whereFieldIdle, conn, technicianId, now).first('id');
  const pauseReason = idle ? null : await readFieldPauseReason(conn, technicianId, now);
  const salesLadder = salesSnapshot(ladder, { ...options, asOfDate: effectiveAsOf });
  return { fieldPaused: !idle, pauseReason, dailyRings, weeklyPace, salesLadder, fridayPay: includeAdminNotes ? fridayPay : personalProof(fridayPay) };
}

async function readLeanV3ForScoreboard(conn, technicianId, { targetMonth, currentMonth, today, monthlyRaw, getMonth, hireDate, now, includeAdminNotes }) {
  const isCurrentMonth = targetMonth === currentMonth;
  const prior = v2Calc.previousYearMonth(targetMonth);
  const priorMonthRaw = await getMonth(prior);
  const grace = newHireGrace(hireDate, prior);
  return readLeanV3Snapshot(conn, technicianId, { today, now, includeAdminNotes, asOfDate: isCurrentMonth ? today : v2Calc.monthWindow(targetMonth).to, isCurrentMonth, priorMonthQualityScore: !grace && priorMonthRaw.complete ? priorMonthRaw.score : null, isNewHireGrace: grace, currentMonthScore: monthlyRaw.complete ? monthlyRaw.score : null });
}

module.exports = {
  readLeanV3Snapshot, readLeanV3ForScoreboard, readDailyRings, readWeeklyPaceSummary, readFridayPayProof,
  __private: { isPerfectDay, salesSnapshot, summarizeRouteStops, resolveClockState, paceBandOf, buildQualityRing, buildCareRing, classifyCommissionSettlements },
};
