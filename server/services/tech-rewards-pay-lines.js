/**
 * Tech Rewards pay lines (Monthly Scorecard v2 PR 6 of 8, owner rulings 2026-11-27 / 2026-11-28
 * Waterfall flat-cap lock): writes flat-dollar bonus pay lines onto W-2 field technician checks.
 *
 * Active kinds (all need GATE_PAYROLL_PAY_LINES):
 *   monthly_score_bonus  GATE_TECH_REWARDS_MONTHLY_BONUS — flat $100 Silver (80-89.99), $200 Gold
 *                        (90+), $300 on 3rd+ consecutive Gold month; due first Friday strictly after
 *                        month end (from 2027-01 on, 60-day lookback).
 *   season_top_prize     GATE_TECH_REWARDS_MONTHLY_BONUS — flat $500 busy-season top prize for Gold
 *                        in >= 5 of 6 months (Mar 1 - Aug 31, from 2027 on, due last Friday of Sept,
 *                        60-day lookback). Skipped when the technician elects 2 paid days off in
 *                        `tech_rewards_season_prize_choices`.
 *   stay_bonus           GATE_TECH_REWARDS_STAY_BONUS — flat anniversary stay bonus ($1,500 Year 1,
 *                        $3,000 Year 3, $5,000 Year 5), due from anniversary through +60 days
 *                        (FIRST_STAY_DATE = 2026-11-20), covering the prior 12 months.
 *
 * Retired v1 kinds (owner 2026-11-27):
 *   december_gift        skipped ($300 December bonus dropped with season rewards).
 *   season_bonus         superseded v1 % season bonus & multiplier (replaced by flat monthly + top prize).
 *   Sync never writes either kind and cleans up any leftover open sync-owned rows; paid rows stay
 *   untouched historical payroll evidence.
 */
const { isDeepStrictEqual } = require('node:util');
const db = require('../models/db');
const { recordAuditEvent } = require('./audit-log');
const { applyAssignable } = require('./technician-eligibility');
const {
  payrollPayLinesLive,
  techRewardsMonthlyBonusLive,
  techRewardsStayBonusLive,
  payrollTimeOffLive,
} = require('../config/feature-gates');
const {
  TECH_REWARDS_SOURCE, techRewardsSourceId, techRewardsOwnKey, techRewardsOwnedSql, KIND_WORDS,
} = require('./payroll-pay-lines');
const { lockPayrollMutations } = require('./payroll-lock');
const { PayrollError } = require('./payroll-w4');
const logger = require('./logger');
const v2Calc = require('./tech-scorecard-v2-calc');
const { addStaffWorkDays, staffWeekStartForWorkDate } = require('../utils/staff-time-work-date');
const timeOffBank = require('./payroll-time-off-bank');
const holidayWork = require('./payroll-holiday-work');

// Lazy requires break circular imports with payroll-runs.js and keep non-scorecard runs lightweight.
const payrollRuns = () => require('./payroll-runs');
const scorecardV2Monthly = () => require('./tech-scorecard-v2-monthly');

const SOURCE_TYPE = TECH_REWARDS_SOURCE;
const MONTHLY = 'monthly_score_bonus';
const TOP_PRIZE = 'season_top_prize';
const STAY = 'stay_bonus';
const RETIRED_GIFT = 'december_gift';
const RETIRED_SEASON = 'season_bonus';
const RETIRED_KINDS = Object.freeze([RETIRED_GIFT, RETIRED_SEASON]);

const FIRST_MONTHLY_BONUS_MONTH = '2027-01';
const FIRST_SEASON_YEAR = 2027;
const FIRST_STAY_DATE = '2026-11-20';
const LOOKBACK_DAYS = 60;
const AUDIT_ACTION = 'payroll.tech_rewards_lines_synced';
const CHOICE_AUDIT_ACTION = 'payroll.season_prize_choice_changed';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PRIZE_CHOICES = Object.freeze(['cash', 'paid_days_off']);

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// typeof guards keep test mocks of feature-gates that omit a reader defaulting cleanly to off.
const payLinesOn = () => typeof payrollPayLinesLive === 'function' && payrollPayLinesLive();
const monthlyBonusOn = () => typeof techRewardsMonthlyBonusLive === 'function' && techRewardsMonthlyBonusLive();
const stayBonusOn = () => typeof techRewardsStayBonusLive === 'function' && techRewardsStayBonusLive();
const timeOffOn = () => typeof payrollTimeOffLive === 'function' && payrollTimeOffLive();

const KIND_GATES = {
  [MONTHLY]: monthlyBonusOn,
  [TOP_PRIZE]: monthlyBonusOn,
  [STAY]: stayBonusOn,
};
const kindOn = (kind) => Boolean(KIND_GATES[kind]) && KIND_GATES[kind]();

const yearOf = (date) => Number(date.slice(0, 4));
const dayLabel = (date) => `${MONTHS[Number(date.slice(5, 7)) - 1]} ${Number(date.slice(8, 10))}, ${date.slice(0, 4)}`;
const monthLabel = (ym) => `${MONTHS[Number(ym.slice(5, 7)) - 1]} ${ym.slice(0, 4)}`;
const dollars = (cents) => `$${(cents / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

// 'YYYY-MM-DD' minus one calendar year (Feb 29 -> Feb 28).
function yearBefore(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const day = m === 2 && d === 29 ? 28 : d;
  return `${String(y - 1).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

const sourceIdOf = techRewardsSourceId;
const ownKeyOf = techRewardsOwnKey;

// ---- Monthly score bonus (pure)

const monthlyLastPayDate = (yearMonth) => addStaffWorkDays(v2Calc.firstFridayAfterMonth(yearMonth), LOOKBACK_DAYS);

/**
 * Calendar months whose flat monthly score bonus is due on a pay run dated `payDate`
 * (from first Friday strictly after month end through LOOKBACK_DAYS after it). Pure.
 */
function monthlyDueInRun(payDate) {
  const due = [];
  let cursor = v2Calc.previousYearMonth(payDate.slice(0, 7));
  for (let i = 0; i < 3; i += 1) {
    if (cursor >= FIRST_MONTHLY_BONUS_MONTH) {
      const firstPay = v2Calc.firstFridayAfterMonth(cursor);
      if (firstPay <= payDate && payDate <= monthlyLastPayDate(cursor)) {
        due.push({ kind: MONTHLY, key: cursor });
      }
    }
    cursor = v2Calc.previousYearMonth(cursor);
  }
  return due.reverse();
}

/** Span for one monthly score bonus: calendar month, clipped at hireDate if hired mid-month. Pure. */
function monthlySpanOf(yearMonth, weekStart, hireDate = null) {
  const { from, to } = v2Calc.monthWindow(yearMonth);
  const coversFrom = hireDate && hireDate > from ? hireDate : from;
  return { earnedWeekStart: weekStart, coversFrom, coversTo: to };
}

function monthlyNote(yearMonth, scored) {
  const tierWord = scored.tier === 'gold'
    ? (scored.consecutiveGoldPrior >= v2Calc.GOLD_STREAK_PRIOR_REQUIRED ? 'Gold 3+ month streak' : 'Gold')
    : 'Silver';
  return `Monthly score bonus (${monthLabel(yearMonth)}): ${tierWord} (score ${scored.score}) — ${dollars(scored.bonusCents)} flat`;
}

// ---- Busy-season top prize (pure)

const seasonTopPrizeLastPayDate = (year) => addStaffWorkDays(v2Calc.seasonTopPrizePayDate(year), LOOKBACK_DAYS);

/** Busy-season top prize due on a pay run dated `payDate` (last Friday of September + 60 days). Pure. */
function seasonTopPrizeDueInRun(payDate) {
  const year = yearOf(payDate);
  const due = year >= FIRST_SEASON_YEAR
    && v2Calc.seasonTopPrizePayDate(year) <= payDate
    && payDate <= seasonTopPrizeLastPayDate(year);
  return due ? [{ kind: TOP_PRIZE, key: String(year) }] : [];
}

/** Span for busy-season top prize: Mar 1 - Aug 31, clipped at hireDate if hired during the season. Pure. */
function seasonSpanOf(year, weekStart, hireDate = null) {
  const { start, end } = v2Calc.seasonWindowV2(year);
  const coversFrom = hireDate && hireDate > start ? hireDate : start;
  return { earnedWeekStart: weekStart, coversFrom, coversTo: end };
}

function seasonTopPrizeNote(year, season, scored) {
  return `Busy-season top prize (${year}): Gold in ${scored.goldMonths} of 6 months (${dayLabel(season.start)} to ${dayLabel(season.end)}) — ${dollars(scored.prizeCents)} flat`;
}

// ---- Flat anniversary stay bonus (pure)

function stayDueInRun(payDate, hireDate) {
  if (!hireDate) return [];
  return v2Calc.stayBonusFlatSchedule(hireDate)
    .filter(({ dueDate }) => dueDate >= FIRST_STAY_DATE && dueDate <= payDate && payDate <= addStaffWorkDays(dueDate, LOOKBACK_DAYS))
    .map(({ years }) => ({ kind: STAY, key: String(years) }));
}

const stayMilestone = (key, hireDate) => (hireDate && v2Calc.stayBonusFlatSchedule(hireDate).find(({ years }) => String(years) === key)) || null;

/** Prior 12 months before the anniversary dueDate (for 29 CFR 778.209 regular-rate overtime allocation). Pure. */
function staySpanOf(dueDate, weekStart) {
  return { earnedWeekStart: weekStart, coversFrom: yearBefore(dueDate), coversTo: addStaffWorkDays(dueDate, -1) };
}

function stayNote(milestone, span) {
  return `${milestone.years}-year stay bonus: ${dollars(milestone.cents)} flat (${dayLabel(span.coversFrom)} to ${dayLabel(span.coversTo)})`;
}

// ---- Technician eligibility & readable hire dates

const recipients = (trx) => applyAssignable(trx('technicians').where({ 'technicians.employment_type': 'w2', 'technicians.role': 'technician' }));

const HIRE_DATE_SQL = "CASE WHEN technicians.hire_date BETWEEN DATE '0100-01-01' AND DATE '9999-12-31' THEN to_char(technicians.hire_date, 'YYYY-MM-DD') END";

const techColumns = (conn) => ['technicians.id', conn.raw(`${HIRE_DATE_SQL} as hire_date`),
  conn.raw('technicians.hire_date IS NOT NULL as hire_on_file')];
const readTech = ({ hire_on_file: onFile, ...row }) => ({ ...row, hire_date: row.hire_date || null, hire_date_bad: Boolean(onFile) && !row.hire_date });

// ---- Readiness checks (week paid / reviewed / check buildable)

async function oldestUnpaidWeek(trx, technicianId, { coversFrom, coversTo, skipClosed = false, onlyWeeks = null }) {
  const from = staffWeekStartForWorkDate(coversFrom);
  const lastWeek = staffWeekStartForWorkDate(coversTo);
  const to = addStaffWorkDays(lastWeek, 6);
  const timesheets = await trx('time_weekly_summary')
    .where({ technician_id: technicianId }).where('week_start', '>=', from).where('week_start', '<=', lastWeek)
    .select('status', trx.raw("to_char(week_start, 'YYYY-MM-DD') AS week_start"),
      trx.raw('COALESCE(regular_minutes, 0) + COALESCE(overtime_minutes, 0) AS minutes'));
  const approved = new Set(timesheets.filter((row) => row.status === 'approved').map((row) => row.week_start));
  const withMinutes = timesheets.filter((row) => Number(row.minutes) > 0).map((row) => row.week_start);
  const worked = (await payrollRuns().workedWeeks(trx, technicianId, from, to)).filter((week) => !approved.has(week));
  const off = timeOffOn()
    ? await trx('payroll_time_off')
      .where({ technician_id: technicianId }).whereIn('kind', ['pto', 'holiday'])
      .where('work_date', '>=', from).where('work_date', '<=', to).where('minutes', '>', 0)
      .distinct(trx.raw(`to_char(${payrollRuns().weekStartSql('work_date')}, 'YYYY-MM-DD') AS week_start`))
    : [];
  const weeks = [...new Set([...withMinutes, ...worked, ...off.map((row) => row.week_start)])].filter((week) => !onlyWeeks || onlyWeeks.has(week));
  if (!weeks.length) return null;
  const paid = new Set((await trx('payroll_checks as c')
    .join('payroll_runs as r', 'r.id', 'c.run_id')
    .where({ 'c.technician_id': technicianId, 'c.status': 'finalized', 'r.status': 'finalized' })
    .whereIn('c.week_start', weeks)
    .select(trx.raw("to_char(c.week_start, 'YYYY-MM-DD') AS week_start"))).map((row) => row.week_start));
  let open = weeks.filter((week) => !paid.has(week));
  if (skipClosed && open.length) {
    const closed = new Set((await trx('payroll_runs').where({ status: 'finalized' }).whereIn('week_start', open)
      .select(trx.raw("to_char(week_start, 'YYYY-MM-DD') AS week_start"))).map((row) => row.week_start));
    open = open.filter((week) => !closed.has(week));
  }
  if (!open.length) return null;
  const decided = new Set((await trx('payroll_runs').where({ status: 'finalized' }).whereIn('week_start', open)
    .whereRaw("EXISTS (SELECT 1 FROM jsonb_array_elements(unpaid_time_off) AS kept WHERE (kept->>'technicianId')::uuid = ?::uuid)", [technicianId])
    .select(trx.raw("to_char(week_start, 'YYYY-MM-DD') AS week_start"))).map((row) => row.week_start));
  return open.filter((week) => !decided.has(week)).sort()[0] || null;
}

async function unpaidHolidayShiftWeek(trx, technicianId, { coversFrom, coversTo }, beforeRun) {
  const from = staffWeekStartForWorkDate(coversFrom);
  const holidays = (await trx('payroll_time_off')
    .where({ technician_id: technicianId, kind: 'holiday' })
    .where('work_date', '>=', coversFrom).where('work_date', '<=', coversTo)
    .select(trx.raw("to_char(work_date, 'YYYY-MM-DD') AS work_date"))).map((row) => row.work_date);
  if (!holidays.length) return null;
  const weeks = (await holidayWork.otherWeeksOfShiftsInto(trx, technicianId, holidays))
    .filter((week) => week < from && week <= beforeRun);
  if (!weeks.length) return null;
  return oldestUnpaidWeek(trx, technicianId, { coversFrom: weeks[0], coversTo: addStaffWorkDays(weeks[weeks.length - 1], 6), onlyWeeks: new Set(weeks) });
}

async function spanWaitOf(trx, run, technicianId, span, amountCents, earned = span) {
  if (await payrollRuns().laterFinalCheckExists(trx, run, [technicianId])) return { reason: 'later_check_final', week: null };
  const banks = timeOffOn() ? await timeOffBank.bankTechnicians(trx, [technicianId]) : new Map();
  const caughtUp = timeOffOn() && !banks.size
    && (await timeOffBank.paidOutInLaterWeek(trx, [technicianId], { weekStart: run.week_start, payDate: run.pay_date })).size > 0;
  const banked = caughtUp ? [technicianId] : [...banks.keys()];
  if (await timeOffBank.laterBankCheckExists(trx, run, banked)
    || await timeOffBank.laterUnpaidDecisionExists(trx, run, banked)
    || await timeOffBank.laterPayoutDecisionExists(trx, run, [technicianId])) {
    return { reason: 'later_bank_use_final', week: null };
  }
  const payoutWeek = (await timeOffBank.payoutsNotFinal(trx, banks, run.week_start)).get(technicianId);
  if (payoutWeek) return { reason: 'bank_payout_not_final', week: payoutWeek };
  const beforeRun = addStaffWorkDays(run.week_start, -1);
  const earlier = { coversFrom: earned.coversFrom, coversTo: beforeRun };
  if (earlier.coversFrom <= earlier.coversTo) {
    const unpaid = await oldestUnpaidWeek(trx, technicianId, earlier);
    if (unpaid) return { reason: 'week_not_paid', week: unpaid };
  }
  if (timeOffOn()) {
    const unpaid = await unpaidHolidayShiftWeek(trx, technicianId, earned, beforeRun);
    if (unpaid) return { reason: 'week_not_paid', week: unpaid };
  }
  const ownWeek = { coversFrom: run.week_start, coversTo: addStaffWorkDays(run.week_start, 6) };
  for (const asked of span.coversTo < run.week_start ? [span, ownWeek] : [span]) {
    const guarded = await payrollRuns().lineGuardWeek(trx, technicianId, {
      amountCents, earnedWeekStart: run.week_start, coversFrom: asked.coversFrom, coversTo: asked.coversTo,
    });
    if (guarded) return { reason: 'week_needs_review', week: guarded };
  }
  return null;
}

async function checkWaitOf(trx, run, technicianId, line) {
  const problem = await payrollRuns().lineOnlyCheckProblem(trx, run, technicianId, line);
  return problem ? { reason: 'no_paycheck', week: null } : null;
}

// ---- Busy-season top prize payout choice ('cash' vs 'paid_days_off')

async function getSeasonPrizeChoice(conn, technicianId, year) {
  const row = await conn('tech_rewards_season_prize_choices')
    .where({ technician_id: technicianId, season_year: year })
    .first('choice');
  return row ? row.choice : 'cash';
}

/**
 * Record whether a technician takes the September busy-season top prize as $500 flat cash
 * or 2 paid days off. Refuses switching away from cash if a finalized check already paid the $500 line.
 */
async function setSeasonPrizeChoice(technicianId, year, choice, actor = null, conn = db) {
  if (typeof technicianId !== 'string' || !UUID_RE.test(technicianId)) {
    throw new PayrollError(404, 'Technician not found.');
  }
  const techId = technicianId.toLowerCase();
  const yr = Number(year);
  if (!Number.isInteger(yr) || yr < FIRST_SEASON_YEAR || yr > 2100) {
    throw new PayrollError(400, `Season year must be an integer from ${FIRST_SEASON_YEAR} to 2100.`);
  }
  if (!PRIZE_CHOICES.includes(choice)) {
    throw new PayrollError(400, 'Pick cash or paid_days_off.');
  }
  const actorId = (actor && typeof actor === 'object' ? actor.id : actor) || null;
  return conn.transaction(async (trx) => {
    await lockPayrollMutations(trx);
    const tech = await trx('technicians').where({ id: techId }).first('id');
    if (!tech) throw new PayrollError(404, 'Technician not found.');
    const sourceId = sourceIdOf(TOP_PRIZE, techId, String(yr));
    const paid = await trx('payroll_pay_lines')
      .where({ technician_id: techId, kind: TOP_PRIZE, source_type: SOURCE_TYPE, source_id: sourceId, status: 'paid' })
      .first('id');
    if (paid && choice !== 'cash') {
      throw new PayrollError(409, `The busy-season top prize for ${yr} is already paid. Void that pay run first.`);
    }
    await trx('tech_rewards_season_prize_choices')
      .insert({ technician_id: techId, season_year: yr, choice, updated_by: actorId })
      .onConflict(['technician_id', 'season_year'])
      .merge({ choice, updated_by: actorId, updated_at: trx.fn.now() });
    if (choice === 'paid_days_off') {
      await trx('payroll_pay_lines')
        .where({ technician_id: techId, kind: TOP_PRIZE, source_type: SOURCE_TYPE, source_id: sourceId, status: 'open' })
        .del();
    }
    await recordAuditEvent({
      trx, critical: true, actor_type: 'admin', actor_id: actorId,
      action: CHOICE_AUDIT_ACTION, resource_type: 'technicians', resource_id: techId,
      metadata: { technician_id: techId, season_year: yr, choice },
    });
    return { technicianId: techId, seasonYear: yr, choice };
  });
}

// ---- Scorecard v2 snapshot reads (pre-transaction REPEATABLE READ + under-lock re-verify)

function monthWithinTenure(yearMonth, hireDate) {
  if (yearMonth < FIRST_MONTHLY_BONUS_MONTH) return false;
  if (!hireDate) return true;
  return hireDate <= v2Calc.monthWindow(yearMonth).to;
}

async function readPriorGoldStreak(conn, technicianId, yearMonth, hireDate) {
  const prev1 = v2Calc.previousYearMonth(yearMonth);
  if (!monthWithinTenure(prev1, hireDate)) return 0;
  const p1 = await scorecardV2Monthly().readMonthlyScorecard(technicianId, prev1, {}, conn);
  if (!p1.complete || p1.tier !== 'gold') return 0;
  const prev2 = v2Calc.previousYearMonth(prev1);
  if (!monthWithinTenure(prev2, hireDate)) return 1;
  const p2 = await scorecardV2Monthly().readMonthlyScorecard(technicianId, prev2, {}, conn);
  return p2.complete && p2.tier === 'gold' ? 2 : 1;
}

async function readMonthlySnapshot(conn, technicianId, yearMonth, hireDate) {
  const current = await scorecardV2Monthly().readMonthlyScorecard(technicianId, yearMonth, {}, conn);
  const consecutiveGoldPrior = current.complete && current.tier === 'gold'
    ? await readPriorGoldStreak(conn, technicianId, yearMonth, hireDate)
    : 0;
  const bonusCents = current.complete
    ? v2Calc.monthlyBonusCents({ score: current.score, consecutiveGoldPrior })
    : 0;
  return {
    complete: Boolean(current.complete),
    score: current.score,
    tier: current.tier,
    safetyCapped: Boolean(current.safetyCapped),
    consecutiveGoldPrior,
    bonusCents,
  };
}

async function readMonthlySnapshotOrNull(snapshot, technicianId, yearMonth, hireDate) {
  try {
    return await snapshot.transaction((savepoint) => readMonthlySnapshot(savepoint, technicianId, yearMonth, hireDate));
  } catch (err) {
    logger.error(`[tech-rewards-pay-lines] monthly ${yearMonth} score could not be read for technician ${technicianId}: ${err.message}`);
    return null;
  }
}

async function readTopPrizeSnapshot(conn, technicianId, year, hireDate = null) {
  const season = await scorecardV2Monthly().readSeasonScorecard(technicianId, year, {}, conn);
  const months = Array.isArray(season.months) ? season.months : [];
  const topPrize = months.length
    ? v2Calc.seasonTopPrize({
      monthlyScores: months.map((m) => {
        if (hireDate && m.window && m.window.to < hireDate) return null;
        return m.complete ? m.score : null;
      }),
    })
    : season.topPrize;
  return {
    qualified: Boolean(topPrize.qualified),
    goldMonths: topPrize.goldMonths,
    scoredMonths: topPrize.scoredMonths,
    averageScore: topPrize.averageScore,
    prizeCents: topPrize.prizeCents,
  };
}

async function readTopPrizeSnapshotOrNull(snapshot, technicianId, year, hireDate = null) {
  try {
    return await snapshot.transaction((savepoint) => readTopPrizeSnapshot(savepoint, technicianId, year, hireDate));
  } catch (err) {
    logger.error(`[tech-rewards-pay-lines] season ${year} top prize score could not be read for technician ${technicianId}: ${err.message}`);
    return null;
  }
}

/**
 * Pre-transaction REPEATABLE READ read-only snapshot of every monthly score bonus and busy-season
 * top prize a pay run dated `payDate` may need (called by payroll-runs.js before opening the run
 * transaction so no run holds two connections or holds the payroll lock during field reads).
 */
async function readSeasonScores(conn, payDate) {
  if (!payLinesOn() || !monthlyBonusOn()) return null;
  const monthlyDue = monthlyDueInRun(payDate);
  const topPrizeDue = seasonTopPrizeDueInRun(payDate);
  if (!monthlyDue.length && !topPrizeDue.length) return null;
  const figures = new Map();
  try {
    await conn.transaction(async (snapshot) => {
      const settled = new Set(
        (await closedLines(snapshot).whereIn('kind', [MONTHLY, TOP_PRIZE])).filter(ownKeyOf).map((line) => line.source_id),
      );
      const techs = (await recipients(snapshot).orderBy('technicians.id').select(techColumns(snapshot))).map(readTech);
      for (const { key: ym } of monthlyDue) {
        const monthEnd = v2Calc.monthWindow(ym).to;
        for (const tech of techs) {
          const sourceId = sourceIdOf(MONTHLY, tech.id, ym);
          if (settled.has(sourceId) || (tech.hire_date && tech.hire_date > monthEnd)) continue;
          figures.set(sourceId, await readMonthlySnapshotOrNull(snapshot, tech.id, ym, tech.hire_date));
        }
      }
      const paidOffChoices = topPrizeDue.length
        ? new Set((await snapshot('tech_rewards_season_prize_choices')
          .where({ choice: 'paid_days_off' })
          .whereIn('season_year', topPrizeDue.map((d) => Number(d.key)))
          .select('technician_id', 'season_year'))
          .map((row) => `${row.technician_id}:${row.season_year}`))
        : new Set();
      for (const { key: yearStr } of topPrizeDue) {
        const year = Number(yearStr);
        const seasonEnd = v2Calc.seasonWindowV2(year).end;
        for (const tech of techs) {
          const sourceId = sourceIdOf(TOP_PRIZE, tech.id, yearStr);
          if (settled.has(sourceId) || paidOffChoices.has(`${tech.id}:${year}`) || (tech.hire_date && tech.hire_date > seasonEnd)) continue;
          figures.set(sourceId, await readTopPrizeSnapshotOrNull(snapshot, tech.id, year, tech.hire_date));
        }
      }
    }, { isolationLevel: 'repeatable read', readOnly: true });
  } catch (err) {
    logger.error(`[tech-rewards-pay-lines] scorecard snapshots could not be read for a pay run dated ${payDate}: ${err.message}`);
    return { figures: new Map(), failed: true };
  }
  return { figures, failed: false };
}

async function readSeasonScoresOfRun(conn, runId) {
  if (!payLinesOn() || !monthlyBonusOn()) return null;
  const run = await conn('payroll_runs').where({ id: runId }).first(conn.raw("to_char(pay_date, 'YYYY-MM-DD') as pay_date"));
  return run ? readSeasonScores(conn, run.pay_date) : null;
}

async function verifySnapshotUnderLock(sourceId, seasonScores, readAgain) {
  const wait = (reason) => ({ wait: { reason, week: null } });
  const read = seasonScores ? seasonScores.figures.get(sourceId) : undefined;
  if (read === undefined && !(seasonScores && seasonScores.failed)) return wait('score_not_read');
  if (!read) return wait('score_read_failed');
  const underLock = await readAgain();
  if (!underLock) return wait('score_read_failed');
  return isDeepStrictEqual(underLock, read) ? read : wait('score_changed');
}

// ---- Candidate pricers

async function priceMonthly(trx, cand, tech, run, { seasonScores, conflict }) {
  const monthWin = v2Calc.monthWindow(cand.key);
  if (tech.hire_date && tech.hire_date > monthWin.to) return { skip: 'hired_after_month' };
  const sourceId = sourceIdOf(MONTHLY, tech.id, cand.key);
  const scored = await verifySnapshotUnderLock(
    sourceId, seasonScores, () => readMonthlySnapshotOrNull(trx, tech.id, cand.key, tech.hire_date),
  );
  if (scored.wait) return conflict || scored;
  if (scored.complete && scored.bonusCents === 0) return { skip: 'score_below_bonus_line' };
  if (conflict) return conflict;
  if (!scored.complete) return { wait: { reason: 'score_incomplete', week: null } };
  if (!tech.hire_date) return { wait: { reason: tech.hire_date_bad ? 'hire_date_invalid' : 'hire_date_missing', week: null } };
  const span = monthlySpanOf(cand.key, run.week_start, tech.hire_date);
  const lastWeek = staffWeekStartForWorkDate(span.coversTo);
  if (run.week_start < lastWeek) return { wait: { reason: 'pay_week_too_early', week: lastWeek } };
  const wait = await spanWaitOf(trx, run, tech.id, span, scored.bonusCents);
  if (wait) return { wait };
  const noCheck = await checkWaitOf(trx, run, tech.id, { kind: MONTHLY, amountCents: scored.bonusCents });
  return noCheck ? { wait: noCheck } : { amountCents: scored.bonusCents, span, note: monthlyNote(cand.key, scored) };
}

async function priceSeasonTopPrize(trx, cand, tech, run, { seasonScores, conflict }) {
  const year = Number(cand.key);
  const season = v2Calc.seasonWindowV2(year);
  if (tech.hire_date && tech.hire_date > season.end) return { skip: 'hired_after_season' };
  if ((await getSeasonPrizeChoice(trx, tech.id, year)) === 'paid_days_off') return { skip: 'chose_paid_days_off' };
  const sourceId = sourceIdOf(TOP_PRIZE, tech.id, cand.key);
  const scored = await verifySnapshotUnderLock(
    sourceId, seasonScores, () => readTopPrizeSnapshotOrNull(trx, tech.id, year, tech.hire_date),
  );
  if (scored.wait) return conflict || scored;
  if (!scored.qualified || !scored.prizeCents) return { skip: 'score_below_bonus_line' };
  if (conflict) return conflict;
  if (!tech.hire_date) return { wait: { reason: tech.hire_date_bad ? 'hire_date_invalid' : 'hire_date_missing', week: null } };
  const span = seasonSpanOf(year, run.week_start, tech.hire_date);
  const lastWeek = staffWeekStartForWorkDate(span.coversTo);
  if (run.week_start < lastWeek) return { wait: { reason: 'pay_week_too_early', week: lastWeek } };
  const wait = await spanWaitOf(trx, run, tech.id, span, scored.prizeCents);
  if (wait) return { wait };
  const noCheck = await checkWaitOf(trx, run, tech.id, { kind: TOP_PRIZE, amountCents: scored.prizeCents });
  return noCheck ? { wait: noCheck } : { amountCents: scored.prizeCents, span, note: seasonTopPrizeNote(year, season, scored) };
}

async function priceStay(trx, cand, tech, run) {
  const milestone = stayMilestone(cand.key, tech.hire_date);
  const span = staySpanOf(milestone.dueDate, run.week_start);
  const lastWeek = staffWeekStartForWorkDate(span.coversTo);
  if (run.week_start < lastWeek) return { wait: { reason: 'pay_week_too_early', week: lastWeek } };
  const wait = await spanWaitOf(trx, run, tech.id, span, milestone.cents);
  if (wait) return { wait };
  const noCheck = await checkWaitOf(trx, run, tech.id, { kind: STAY, amountCents: milestone.cents });
  return noCheck ? { wait: noCheck } : { amountCents: milestone.cents, span, note: stayNote(milestone, span) };
}

const PRICE = { [MONTHLY]: priceMonthly, [TOP_PRIZE]: priceSeasonTopPrize, [STAY]: priceStay };
const OTHER_LINE = {
  [MONTHLY]: 'other_monthly_line',
  [TOP_PRIZE]: 'other_top_prize_line',
  [STAY]: 'other_stay_line',
};

// ---- Sync & status readers

const closedLines = (conn, where = {}) => conn('payroll_pay_lines').where({ source_type: SOURCE_TYPE, ...where }).whereNot({ status: 'open' })
  .select('technician_id', 'kind', 'source_type', 'source_id');

async function stayBonusStatus(conn, technicianId, hireDate, today) {
  const settledKeys = (await closedLines(conn, { technician_id: technicianId, kind: STAY })).map(ownKeyOf).filter(Boolean).map((own) => own.key);
  const dated = stayDueInRun(today, hireDate).map((due) => due.key).filter((key) => !settledKeys.includes(key));
  const recipient = dated.length ? await recipients(conn).where('technicians.id', technicianId).first('technicians.id') : null;
  return { settledKeys, payableKeys: recipient ? dated : [] };
}

async function paidLineCentsOf(conn, kind, technicianId, key) {
  const row = await conn('payroll_pay_lines as line')
    .join('payroll_checks as paid', 'paid.id', 'line.check_id')
    .join('payroll_runs as run', 'run.id', 'paid.run_id')
    .where({
      'line.technician_id': technicianId, 'line.kind': kind, 'line.status': 'paid', 'line.source_type': SOURCE_TYPE,
      'line.source_id': sourceIdOf(kind, technicianId, String(key)), 'paid.status': 'finalized', 'run.status': 'finalized',
    })
    .first('line.technician_id', 'line.kind', 'line.source_type', 'line.source_id', 'line.amount_cents');
  return row && ownKeyOf(row) ? Number(row.amount_cents) : null;
}

const monthlyBonusPaidCents = (conn, technicianId, yearMonth) => paidLineCentsOf(conn, MONTHLY, technicianId, yearMonth);
const seasonTopPrizePaidCents = (conn, technicianId, year) => paidLineCentsOf(conn, TOP_PRIZE, technicianId, year);
// Preserved for legacy v1 scoreboard readers until Scoreboard v2 (PR 8) replaces them.
const seasonBonusPaidCents = (conn, technicianId, year) => paidLineCentsOf(conn, RETIRED_SEASON, technicianId, year);

const lineColumns = (trx) => ['id', 'technician_id', 'kind', 'status', 'amount_cents', 'note', 'counted_check_ids', 'source_type', 'source_id',
  trx.raw("to_char(earned_week_start, 'YYYY-MM-DD') as earned_week_start"),
  trx.raw("to_char(covers_from, 'YYYY-MM-DD') as covers_from"),
  trx.raw("to_char(covers_to, 'YYYY-MM-DD') as covers_to")];

const waitRow = (w) => ({ technician_id: w.technicianId, kind: w.kind, source_id: w.sourceId, reason: w.reason, week: w.week });

const WAIT_WORDS = {
  week_not_paid: (w) => `the week of ${dayLabel(w.week)} is not paid yet`,
  week_needs_review: (w) => `the week of ${dayLabel(w.week)} has a timesheet to approve or an automatic clock-out to review`,
  no_paycheck: () => 'no paycheck can be worked out for them on this pay run (check their pay rate, and the tax tables for the pay date)',
  later_check_final: () => 'a later paycheck of theirs is already final, so this pay run cannot hold one for them',
  later_bank_use_final: () => 'a later pay run that is already final used their time-off bank, so this pay run cannot hold a paycheck for them',
  bank_payout_not_final: (w) => `their time-off bank payout is set for the week of ${dayLabel(w.week)}, and that pay run is not final yet`,
  hire_date_missing: () => 'their hire date is not on file, so the pay run cannot confirm their employment dates',
  hire_date_invalid: () => 'their hire date on file is not a date the pay run can read, so correct it on their staff profile',
  pay_week_too_early: (w) => `this pay run pays an earlier week than the week of ${dayLabel(w.week)}, the last week the bonus covers`,
  other_monthly_line: () => 'a monthly score bonus line that the pay run did not write is already on file for them, so check that line first',
  other_top_prize_line: () => 'a busy-season top prize line that the pay run did not write is already on file for them, so check that line first',
  other_stay_line: () => 'a stay bonus line that the pay run did not write is already on file for them, so check that line first',
  score_incomplete: () => 'their monthly score has no scored parts yet, and a bonus is never worked out from an empty score',
  score_read_failed: () => 'the pay run could not read their scorecard because of an error, so report it',
  score_not_read: () => 'their scorecard was not read for this pay run, so recompute it',
  score_changed: () => 'their scorecard changed while this pay run was worked out, so recompute it',
};

async function saveWaits(trx, run, waits) {
  await trx('payroll_runs').where({ id: run.id, status: 'draft' })
    .update({ tech_rewards_waits: waits.length ? JSON.stringify(waits.map(waitRow)) : null });
}

const clearWaits = (trx, run) => trx('payroll_runs').where({ id: run.id, status: 'draft' }).whereNotNull('tech_rewards_waits')
  .update({ tech_rewards_waits: null });

async function audit(trx, actorId, run, metadata) {
  await recordAuditEvent({
    trx, critical: true, actor_type: 'admin', actor_id: actorId,
    action: AUDIT_ACTION, resource_type: 'payroll_pay_lines', resource_id: null,
    metadata: { run_id: run.id, week_start: run.week_start, ...metadata },
  });
}

async function dropOpenLines(trx, lock, kinds) {
  const query = trx('payroll_pay_lines').where({ source_type: SOURCE_TYPE, status: 'open' }).whereIn('kind', kinds)
    .whereRaw(techRewardsOwnedSql()).select('id');
  if (lock) query.forUpdate();
  const ids = (await query).map((row) => row.id);
  if (ids.length) await trx('payroll_pay_lines').whereIn('id', ids).del();
  return ids;
}

async function dropRewardLinesOfWeek(trx, weekStart) {
  const rows = await trx('payroll_pay_lines').where({ source_type: SOURCE_TYPE, status: 'open', earned_week_start: weekStart })
    .whereRaw(techRewardsOwnedSql()).del().returning('id');
  return rows.map((row) => (row && row.id ? row.id : row));
}

async function loadTechs(trx, run, lock, dateDue, openHere) {
  let ids = null;
  if (!dateDue.length) {
    const dated = kindOn(STAY)
      ? (await recipients(trx).whereNotNull('technicians.hire_date').select(techColumns(trx))).map(readTech)
        .filter((row) => row.hire_date_bad || stayDueInRun(run.pay_date, row.hire_date).length)
      : [];
    ids = [...new Set([...dated.map((row) => row.id), ...openHere.filter((line) => line.kind === STAY).map((line) => line.technician_id)])];
    if (!ids.length) return [];
  }
  const query = recipients(trx).orderBy('technicians.id').select(techColumns(trx));
  if (ids) query.whereIn('technicians.id', ids);
  if (lock) query.forShare();
  return (await query).map(readTech);
}

async function loadState(trx, run, lock) {
  const openQuery = trx('payroll_pay_lines').where({ source_type: SOURCE_TYPE, status: 'open' }).select(lineColumns(trx));
  if (lock) openQuery.forUpdate();
  const allOpen = await openQuery;
  const closed = await closedLines(trx);
  const ownOpen = allOpen.filter((line) => ownKeyOf(line));
  const foreignKeys = new Set([...allOpen, ...closed].filter((line) => !ownKeyOf(line)).map((line) => line.source_id));
  const openHere = ownOpen.filter((line) => line.earned_week_start === run.week_start);
  const settled = new Set(closed.filter((line) => ownKeyOf(line)).map((line) => line.source_id));
  const dateDue = [
    ...(kindOn(MONTHLY) ? monthlyDueInRun(run.pay_date) : []),
    ...(kindOn(TOP_PRIZE) ? seasonTopPrizeDueInRun(run.pay_date) : []),
  ];
  const techs = await loadTechs(trx, run, lock, dateDue, openHere);
  const techById = new Map(techs.map((row) => [row.id, row]));
  const candidates = new Map();
  for (const tech of techs) {
    const due = [...dateDue, ...(kindOn(STAY) ? stayDueInRun(run.pay_date, tech.hire_date) : [])];
    for (const { kind, key } of due) {
      candidates.set(sourceIdOf(kind, tech.id, key), { kind, key, technicianId: tech.id, due: true });
    }
  }
  const dateKeys = new Set(dateDue.map((d) => `${d.kind}:${d.key}`));
  for (const line of openHere) {
    const own = ownKeyOf(line);
    if (own && !candidates.has(line.source_id) && KIND_GATES[line.kind]) {
      candidates.set(line.source_id, {
        kind: line.kind, key: own.key, technicianId: line.technician_id,
        due: line.kind === STAY ? !techById.has(line.technician_id) : dateKeys.has(`${line.kind}:${own.key}`),
      });
    }
  }
  const dueKinds = [...new Set([...candidates.values()].filter((cand) => cand.due).map((cand) => cand.kind))];
  const kindLines = dueKinds.length
    ? await trx('payroll_pay_lines').whereIn('kind', dueKinds).whereNot({ status: 'voided' })
      .select('technician_id', 'kind', 'source_type', 'source_id')
    : [];
  const handMade = new Set(kindLines.filter((line) => !ownKeyOf(line)).map((line) => `${line.kind}:${line.technician_id}`));
  return {
    candidates,
    techById,
    settled,
    handMade,
    foreignKeys,
    unreadHire: kindOn(STAY) ? techs.filter((tech) => tech.hire_date_bad).map((tech) => tech.id) : [],
    openBySource: new Map(ownOpen.map((line) => [line.source_id, line])),
  };
}

const changed = (open, { amountCents, span, note }) => Number(open.amount_cents) !== amountCents
  || open.covers_from !== span.coversFrom || open.covers_to !== span.coversTo || (open.note || null) !== (note || null);

const moveLine = (trx, id, priced) => trx('payroll_pay_lines').where({ id, status: 'open' }).update({
  amount_cents: priced.amountCents, earned_week_start: priced.span.earnedWeekStart,
  covers_from: priced.span.coversFrom, covers_to: priced.span.coversTo,
  ...(priced.note ? { note: priced.note } : {}),
  updated_at: trx.fn.now(),
});

async function applyCandidate(trx, run, sourceId, cand, state) {
  const open = state.openBySource.get(sourceId);
  const here = Boolean(open) && open.earned_week_start === run.week_start;
  const tech = state.techById.get(cand.technicianId);
  const conflict = state.handMade.has(`${cand.kind}:${cand.technicianId}`) || state.foreignKeys.has(sourceId)
    ? { wait: { reason: OTHER_LINE[cand.kind], week: null } } : null;
  const scoreDriven = cand.kind === MONTHLY || cand.kind === TOP_PRIZE;
  let priced;
  if (!cand.due) priced = { skip: 'not_due_in_this_run' };
  else if (!tech) priced = { skip: 'not_active' };
  else if (conflict && !scoreDriven) priced = conflict;
  else priced = await PRICE[cand.kind](trx, cand, tech, run, { seasonScores: state.seasonScores, conflict });
  if (priced.skip || priced.wait) {
    if (here) await trx('payroll_pay_lines').where({ id: open.id }).del();
    return { skip: priced.skip, wait: priced.wait, removed: here ? open.id : null };
  }
  const { span } = priced;
  if (open) {
    if (here && !changed(open, priced)) return {};
    await moveLine(trx, open.id, priced);
    return { updated: open.id };
  }
  const [inserted] = await trx('payroll_pay_lines').insert({
    technician_id: cand.technicianId,
    kind: cand.kind,
    amount_cents: priced.amountCents,
    earned_week_start: span.earnedWeekStart,
    covers_from: span.coversFrom,
    covers_to: span.coversTo,
    ...(priced.note ? { note: priced.note } : {}),
    source_type: SOURCE_TYPE,
    source_id: sourceId,
  }).returning('id');
  return { added: inserted && inserted.id ? inserted.id : inserted };
}

async function syncTechRewardLines(run, trx, { lock = true, actorId = null, seasonScores = null } = {}) {
  const result = { added: 0, updated: 0, removed: 0, skipped: [], waits: [] };
  if (!payLinesOn()) {
    await clearWaits(trx, run);
    return result;
  }
  const offKinds = Object.keys(KIND_GATES).filter((kind) => !kindOn(kind));
  const allOff = offKinds.length === Object.keys(KIND_GATES).length;
  if (allOff) await clearWaits(trx, run);
  // Always clean up any open sync-owned retired v1 lines alongside any off active kinds.
  const dropKinds = [...new Set([...offKinds, ...RETIRED_KINDS])];
  const dropped = await dropOpenLines(trx, lock, dropKinds);
  if (dropped.length) await audit(trx, actorId, run, { gate: 'off', removed_count: dropped.length, removed_line_ids: dropped });
  if (allOff) return { ...result, removed: dropped.length };
  const state = { ...(await loadState(trx, run, lock)), seasonScores };
  const ids = { added: [], updated: [], removed: [] };
  let examined = 0;
  let unchanged = 0;
  for (const [sourceId, cand] of [...state.candidates].sort(([a], [b]) => (a < b ? -1 : 1))) {
    if (state.settled.has(sourceId)) continue;
    examined += 1;
    const done = await applyCandidate(trx, run, sourceId, cand, state);
    if (!Object.keys(done).length) unchanged += 1;
    for (const key of Object.keys(ids)) if (done[key]) ids[key].push(done[key]);
    if (done.skip) result.skipped.push({ technicianId: cand.technicianId, kind: cand.kind, reason: done.skip });
    if (done.wait) result.waits.push({ technicianId: cand.technicianId, kind: cand.kind, sourceId, ...done.wait });
  }
  for (const technicianId of state.unreadHire) result.waits.push({ technicianId, kind: STAY, sourceId: null, reason: 'hire_date_invalid', week: null });
  await saveWaits(trx, run, result.waits);
  Object.assign(result, { added: ids.added.length, updated: ids.updated.length, removed: ids.removed.length + dropped.length });
  if (examined || state.unreadHire.length) {
    await audit(trx, actorId, run, {
      added_line_ids: ids.added, updated_line_ids: ids.updated, removed_line_ids: ids.removed, unchanged_count: unchanged,
      skipped: result.skipped.map((s) => ({ technician_id: s.technicianId, kind: s.kind, reason: s.reason })),
      waits: result.waits.map(waitRow),
    });
  }
  return result;
}

function describeWaitLine(w, tech, row) {
  if (w.kind === STAY && w.reason === 'hire_date_invalid' && w.source_id == null) {
    return row.status === 'draft' && tech.hire_date_bad ? { what: KIND_WORDS[STAY], limit: null } : null;
  }
  const own = ownKeyOf({ technician_id: w.technician_id, kind: w.kind, source_type: SOURCE_TYPE, source_id: w.source_id });
  if (!own) return null;
  if (w.kind === MONTHLY) {
    const monthEnd = v2Calc.monthWindow(own.key).to;
    return tech.hire_date && tech.hire_date > monthEnd
      ? null
      : { what: `${KIND_WORDS[MONTHLY]} (${monthLabel(own.key)})`, limit: monthlyLastPayDate(own.key) };
  }
  if (w.kind === TOP_PRIZE) {
    const year = Number(own.key);
    return tech.hire_date && tech.hire_date > v2Calc.seasonWindowV2(year).end
      ? null
      : { what: `${KIND_WORDS[TOP_PRIZE]} (${own.key})`, limit: seasonTopPrizeLastPayDate(year) };
  }
  const milestone = stayDueInRun(row.pay_date, tech.hire_date).some((due) => due.key === own.key) && stayMilestone(own.key, tech.hire_date);
  return milestone
    ? { what: `${KIND_WORDS[STAY]} (${own.key} ${own.key === '1' ? 'year' : 'years'})`, limit: addStaffWorkDays(milestone.dueDate, LOOKBACK_DAYS) }
    : null;
}

async function waitNotes(conn, runId) {
  if (!payLinesOn() || !Object.keys(KIND_GATES).some(kindOn)) return [];
  const row = await conn('payroll_runs').where({ id: runId })
    .first('status', 'tech_rewards_waits', conn.raw("to_char(pay_date, 'YYYY-MM-DD') as pay_date"));
  const keyOf = (w) => ownKeyOf({ technician_id: w.technician_id, kind: w.kind, source_type: SOURCE_TYPE, source_id: w.source_id });
  const dateless = (w) => w.kind === STAY && w.reason === 'hire_date_invalid' && w.source_id == null;
  const waits = (row && Array.isArray(row.tech_rewards_waits) ? row.tech_rewards_waits : [])
    .filter((w) => kindOn(w.kind) && KIND_WORDS[w.kind] && WAIT_WORDS[w.reason] && (keyOf(w) || dateless(w)));
  if (!waits.length) return [];
  const paid = new Set((await closedLines(conn).whereIn('source_id', waits.map((w) => w.source_id).filter(Boolean)))
    .filter((line) => ownKeyOf(line)).map((line) => line.source_id));
  const techs = new Map((await recipients(conn).whereIn('technicians.id', waits.map((w) => w.technician_id))
    .select([...techColumns(conn), 'technicians.name']))
    .map((tech) => [tech.id, readTech(tech)]));
  const topPrizeYears = [...new Set(waits.filter((w) => w.kind === TOP_PRIZE).map((w) => Number(keyOf(w)?.key)).filter(Boolean))];
  const paidOffChoices = topPrizeYears.length
    ? new Set((await conn('tech_rewards_season_prize_choices')
      .where({ choice: 'paid_days_off' })
      .whereIn('season_year', topPrizeYears)
      .whereIn('technician_id', waits.map((w) => w.technician_id))
      .select('technician_id', 'season_year'))
      .map((r) => `${r.technician_id}:${r.season_year}`))
    : new Set();
  const notes = [];
  for (const w of waits) {
    const tech = techs.get(w.technician_id);
    if (!tech || paid.has(w.source_id)) continue;
    if (w.kind === TOP_PRIZE && paidOffChoices.has(`${w.technician_id}:${keyOf(w)?.key}`)) continue;
    const line = describeWaitLine(w, tech, row);
    if (line) {
      const state = row.status === 'draft' ? `waits: ${WAIT_WORDS[w.reason](w)}` : 'was not on this pay run';
      notes.push(`${line.what} for ${tech.name} ${state}${line.limit ? `. Only a pay run dated ${dayLabel(line.limit)} or earlier can add it` : ''}`);
    }
  }
  return notes.sort();
}

/** Void guard: refuses voiding a finalized run whose check was counted into a historical paid v1 bonus. */
async function paidBonusCounting(trx, run) {
  const found = await trx('payroll_pay_lines as b')
    .join('payroll_checks as bc', 'bc.id', 'b.check_id')
    .where({ 'b.status': 'paid', 'bc.status': 'finalized' })
    .whereNot('bc.run_id', run.id)
    .whereRaw("b.counted_check_ids && ARRAY(SELECT c.id FROM payroll_checks AS c WHERE c.run_id = ? AND c.status = 'finalized')", [run.id])
    .first('b.kind');
  return found ? found.kind : null;
}

module.exports = {
  SOURCE_TYPE,
  RETIRED_KINDS,
  FIRST_MONTHLY_BONUS_MONTH,
  monthlyDueInRun,
  monthlyLastPayDate,
  monthlySpanOf,
  monthlyBonusPaidCents,
  FIRST_SEASON_YEAR,
  seasonTopPrizeDueInRun,
  seasonTopPrizeLastPayDate,
  seasonSpanOf,
  seasonTopPrizePaidCents,
  getSeasonPrizeChoice,
  setSeasonPrizeChoice,
  FIRST_STAY_DATE,
  stayDueInRun,
  staySpanOf,
  seasonBonusPaidCents,
  readSeasonScores,
  readSeasonScoresOfRun,
  sourceIdOf,
  syncTechRewardLines,
  dropRewardLinesOfWeek,
  paidBonusCounting,
  HIRE_DATE_SQL,
  stayBonusStatus,
  waitNotes,
  oldestUnpaidWeek,
  unpaidHolidayShiftWeek,
};
