/**
 * Tech Rewards pay lines. Nothing writes one any more: the monthly score bonus, the busy-season top prize, the stay bonus, the
 * December gift and the v1 season bonus are retired (owner 2026-11-27, 2026-12-20; the code that added them to pay runs was
 * removed on the owner's word 2026-12-30). What stays:
 *   - a pay run drops any open line the old sync wrote, so none is ever paid (dropOpenRewardLines, dropRewardLinesOfWeek);
 *   - paid lines stay payroll history: the scoreboards read them, and a run one was worked out from cannot be voided first
 *     (paidBonusCounting);
 *   - readers other payroll code shares (oldestUnpaidWeek, HIRE_DATE_SQL).
 */
const db = require('../models/db');
const { recordAuditEvent } = require('./audit-log');
const { payrollPayLinesLive, payrollTimeOffLive } = require('../config/feature-gates');
const { TECH_REWARDS_SOURCE, techRewardsSourceId, techRewardsOwnKey, techRewardsOwnedSql } = require('./payroll-pay-lines');
const { lockPayrollMutations } = require('./payroll-lock');
const { PayrollError } = require('./payroll-w4');
const { addStaffWorkDays, staffWeekStartForWorkDate } = require('../utils/staff-time-work-date');

// A lazy require breaks the circular import with payroll-runs.js.
const payrollRuns = () => require('./payroll-runs');

const SOURCE_TYPE = TECH_REWARDS_SOURCE;
const FIRST_MONTHLY_BONUS_MONTH = '2027-01';
const FIRST_SEASON_YEAR = 2027;
const AUDIT_ACTION = 'payroll.tech_rewards_lines_synced';
const CHOICE_AUDIT_ACTION = 'payroll.season_prize_choice_changed';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PRIZE_CHOICES = Object.freeze(['cash']);

// typeof guards keep test mocks of feature-gates that omit a reader defaulting cleanly to off.
const payLinesOn = () => typeof payrollPayLinesLive === 'function' && payrollPayLinesLive();
const timeOffOn = () => typeof payrollTimeOffLive === 'function' && payrollTimeOffLive();

const sourceIdOf = techRewardsSourceId;
const ownKeyOf = techRewardsOwnKey;

const HIRE_DATE_SQL = "CASE WHEN technicians.hire_date BETWEEN DATE '0100-01-01' AND DATE '9999-12-31' THEN to_char(technicians.hire_date, 'YYYY-MM-DD') END";

async function oldestUnpaidWeek(trx, technicianId, { coversFrom, coversTo, skipClosed = false }) {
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
  const weeks = [...new Set([...withMinutes, ...worked, ...off.map((row) => row.week_start)])];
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

// ---- Busy-season top prize payout choice (cash only; paid_days_off retired owner 2026-12-20)

async function getSeasonPrizeChoice() {
  return 'cash';
}

/**
 * Record a technician's September busy-season top prize payout choice (cash only; paid_days_off retired).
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
    throw new PayrollError(400, 'Only cash is supported for the busy-season top prize.');
  }
  const actorId = (actor && typeof actor === 'object' ? actor.id : actor) || null;
  return conn.transaction(async (trx) => {
    await lockPayrollMutations(trx);
    const tech = await trx('technicians').where({ id: techId }).first('id');
    if (!tech) throw new PayrollError(404, 'Technician not found.');
    await trx('tech_rewards_season_prize_choices')
      .insert({ technician_id: techId, season_year: yr, choice, updated_by: actorId })
      .onConflict(['technician_id', 'season_year'])
      .merge({ choice, updated_by: actorId, updated_at: trx.fn.now() });
    await recordAuditEvent({
      trx, critical: true, actor_type: 'admin', actor_id: actorId,
      action: CHOICE_AUDIT_ACTION, resource_type: 'technicians', resource_id: techId,
      metadata: { technician_id: techId, season_year: yr, choice },
    });
    return { technicianId: techId, seasonYear: yr, choice };
  });
}

// ---- What pay runs have paid

const closedLines = (conn, where = {}) => conn('payroll_pay_lines').where({ source_type: SOURCE_TYPE, ...where }).whereNot({ status: 'open' })
  .select('technician_id', 'kind', 'source_type', 'source_id');

// The stay bonus milestones a pay run settled, as years of service in text.
async function stayBonusStatus(conn, technicianId) {
  const lines = await closedLines(conn, { technician_id: technicianId, kind: 'stay_bonus' });
  return { settledKeys: lines.map(ownKeyOf).filter(Boolean).map((own) => own.key) };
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

const monthlyBonusPaidCents = (conn, technicianId, yearMonth) => paidLineCentsOf(conn, 'monthly_score_bonus', technicianId, yearMonth);
const seasonTopPrizePaidCents = (conn, technicianId, year) => paidLineCentsOf(conn, 'season_top_prize', technicianId, year);
const seasonBonusPaidCents = (conn, technicianId, year) => paidLineCentsOf(conn, 'season_bonus', technicianId, year);

// ---- Leftover open lines

// Every open line the old sync owned comes off when a pay run is written, so the run never pays one. A line somebody made by hand
// (techRewardsOwnedSql) stays.
async function dropOpenRewardLines(run, trx, actorId = null) {
  if (!payLinesOn()) return [];
  const ids = (await trx('payroll_pay_lines').where({ source_type: SOURCE_TYPE, status: 'open' })
    .whereRaw(techRewardsOwnedSql()).forUpdate().select('id')).map((row) => row.id);
  if (!ids.length) return ids;
  await trx('payroll_pay_lines').whereIn('id', ids).del();
  await recordAuditEvent({
    trx, critical: true, actor_type: 'admin', actor_id: actorId,
    action: AUDIT_ACTION, resource_type: 'payroll_pay_lines', resource_id: null,
    metadata: { run_id: run.id, week_start: run.week_start, gate: 'off', removed_count: ids.length, removed_line_ids: ids },
  });
  return ids;
}

async function dropRewardLinesOfWeek(trx, weekStart) {
  const rows = await trx('payroll_pay_lines').where({ source_type: SOURCE_TYPE, status: 'open', earned_week_start: weekStart })
    .whereRaw(techRewardsOwnedSql()).del().returning('id');
  return rows.map((row) => (row && row.id ? row.id : row));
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
  FIRST_MONTHLY_BONUS_MONTH,
  monthlyBonusPaidCents,
  FIRST_SEASON_YEAR,
  seasonTopPrizePaidCents,
  getSeasonPrizeChoice,
  setSeasonPrizeChoice,
  seasonBonusPaidCents,
  sourceIdOf,
  dropOpenRewardLines,
  dropRewardLinesOfWeek,
  paidBonusCounting,
  HIRE_DATE_SQL,
  stayBonusStatus,
  oldestUnpaidWeek,
};
