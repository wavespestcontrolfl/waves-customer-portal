/**
 * Minimum paid week (offer letter draft, "Hours and schedule": "40 paid hours in each full workweek. Paid time off
 * and paid holidays count toward the 40. This is a minimum: Waves pays every hour you work." and "Your first and
 * last week pay the days you are scheduled."; owner 2026-11-21 "lets do these now").
 *
 * A W-2 technician whose minimum is set (technicians.paid_week_minimum_hours, a setting; NULL = none, today's pay;
 * each change applies from the pay week it is saved in, payroll_week_minimum_changes) is paid at least that many hours in a week that has a paycheck. The hours worked, the paid time off (not the
 * hours a payout paid out) and the paid holidays count toward it. Rule owner 2026-11-23 *a*: in a week with unpaid
 * time, the minimum is the weekly minimum less the unpaid hours (time off the bank could not pay). The hours the
 * minimum adds are a line of their own, "Minimum week pay", at the straight rate: they are not hours worked, so
 * they never make overtime, and the bank earns nothing on them.
 *
 * The scheduled days are Monday to Thursday (the letter: four 10-hour days). The first week counts the scheduled
 * days on and after the hire date. The last week is the week of the employee's last day, which the owner types when
 * they leave (technicians.paid_week_minimum_last_day; owner 2026-11-23 *a*): it counts the scheduled days up to that
 * day, and a later week pays no minimum; time off the bank did not pay lowers the minimum only up to that day. The
 * setter refuses a change of the last day once a final check covers its week (payroll-time-off.js setWeekMinimum),
 * so nothing is guessed and a paid week never changes. A week that ends before the hire date on file (an earlier stay, a
 * rehire moved the hire date) gets no minimum: only the current stay's dates are on file (owner 2026-11-23 *a*; an
 * old-stay week paid after a rehire gets its missing hours as a pay line by hand). No readable hire date: the week
 * is held with a reason (Staff: enter it).
 *
 * Not here: a week with no recorded work and no time off gets none from the minimum (also a check for a pay line
 * alone).
 */
const { addStaffWorkDays } = require('../utils/staff-time-work-date');
const { normalizeWorkDays } = require('./technician-eligibility');

const SCHEDULED_DAYS = 4;
const DEFAULT_WORK_DAYS = Object.freeze([1, 2, 3, 4]); // Mon-Thu (four 10-hour days)
// Read lazily: tech-rewards-pay-lines.js reads the pay run module at call time too.
const hireDateSql = () => require('./tech-rewards-pay-lines').HIRE_DATE_SQL;

// Minutes as whole hundredths, so the sums never meet a float.
const hundredths = (minutes) => Math.round(Number(minutes || 0) * 100);

function scheduledWorkDaysOf(workDays) {
  const normalized = typeof normalizeWorkDays === 'function' ? normalizeWorkDays(workDays) : null;
  return normalized && normalized.length ? normalized : DEFAULT_WORK_DAYS;
}

/**
 * The minutes the minimum guarantees in one technician's week (`target`, the minimum less unpaid time off) and the
 * minutes it adds to the hours on file (`added`), pure. All inputs are minutes (numbers or decimal strings).
 *   minimumHours   the weekly minimum (the setting)
 *   weekStart      the Monday of the pay week ('YYYY-MM-DD')
 *   hireDate       day 1 of the job, or null (every scheduled day from the start counts)
 *   lastDay        the employee's last day, or null (every scheduled day to the end counts)
 *   paidMinutes    worked (regular + overtime), paid time off (not a payout) and paid holiday minutes of the week
 *   unpaidMinutes  time-off minutes of the week that were not paid (not those before the hire date)
 *   workDays       optional JS weekday array (0=Sun..6=Sat) from technicians.work_days; defaults to Mon-Thu
 */
function minimumWeekMinutes({
  minimumHours, weekStart, hireDate = null, lastDay = null, paidMinutes, unpaidMinutes = 0, workDays = null,
}) {
  const scheduled = new Set(scheduledWorkDaysOf(workDays));
  let days = 0;
  for (let n = 0; n < 7; n += 1) {
    const day = addStaffWorkDays(weekStart, n);
    const dow = new Date(`${day}T12:00:00Z`).getUTCDay();
    if (!scheduled.has(dow)) continue;
    if (hireDate && day < hireDate) continue;
    if (lastDay && day > lastDay) continue;
    days += 1;
  }
  const target = Math.max(0, Math.round((hundredths(Number(minimumHours) * 60) * days) / scheduled.size) - hundredths(unpaidMinutes));
  return { target: target / 100, added: Math.max(0, target - hundredths(paidMinutes)) / 100 };
}

// The time off of the week the bank did NOT pay on the days [from, to], from the week's own figures: booked minutes
// (payroll_time_off, kind pto) less the minutes the bank paid that day (pto_bank.paidDays). Per technician among
// `rows` (each { technician_id, pto_bank, from, to }): Map of id -> minutes.
async function unpaidOnDays(conn, rows, start, end) {
  const out = new Map();
  if (!rows.length) return out;
  const booked = await conn('payroll_time_off')
    .whereIn('technician_id', rows.map((row) => row.technician_id))
    .whereBetween('work_date', [start, end])
    .where({ kind: 'pto' })
    .select('technician_id', 'minutes', conn.raw("to_char(work_date, 'YYYY-MM-DD') AS day"));
  for (const row of rows) {
    const paid = new Map(((row.pto_bank && row.pto_bank.paidDays) || []).map((d) => [d.workDate, hundredths(d.minutes)]));
    let unpaid = 0;
    for (const day of booked) {
      if (day.technician_id !== row.technician_id || day.day < row.from || day.day > row.to) continue;
      unpaid += Math.max(0, hundredths(day.minutes) - (paid.get(day.day) || 0));
      paid.delete(day.day);
    }
    out.set(row.technician_id, unpaid / 100);
  }
  return out;
}

// Explicit unpaid leave recorded in payroll_time_off (kind 'unpaid') on the days [from, to] of each stay.
// Per technician among `rows` (each { technician_id, from, to }): Map of id -> minutes.
async function explicitUnpaidOnDays(conn, rows, start, end) {
  const out = new Map();
  if (!rows.length) return out;
  const booked = await conn('payroll_time_off')
    .whereIn('technician_id', rows.map((row) => row.technician_id))
    .whereBetween('work_date', [start, end])
    .where({ kind: 'unpaid' })
    .select('technician_id', 'minutes', conn.raw("to_char(work_date, 'YYYY-MM-DD') AS day"));
  for (const row of rows) {
    let unpaid = 0;
    for (const day of booked) {
      if (day.technician_id !== row.technician_id || day.day < row.from || day.day > row.to) continue;
      unpaid += hundredths(day.minutes);
    }
    out.set(row.technician_id, unpaid / 100);
  }
  return out;
}

// Each row whose technician is inside their stay bounds during [start, end], clipped to [hireDate, lastDay].
function stayBoundsRows(rows, techs, start, end) {
  const out = [];
  for (const row of rows) {
    const tech = techs.get(row.technician_id);
    if (!tech || !tech.stay || (tech.stay.lastDay && start > tech.stay.lastDay)) continue;
    const { hireDate, lastDay } = tech.stay;
    out.push({
      technician_id: row.technician_id,
      from: hireDate && hireDate > start ? hireDate : start,
      to: lastDay && lastDay < end ? lastDay : end,
    });
  }
  return out;
}

const NO_HIRE_DATE = 'This employee has a minimum paid week and no readable hire date on file, so the days of the first week '
  + 'cannot be counted. Enter the hire date (Staff).';

// The days the minimum counts in a pay week [start, end] that reaches the hire date on file: { hireDate, lastDay },
// from the hire date to a last day on or after it (a last day before it ended an earlier stay). A week that ends
// before the hire date gets no minimum (null): only the current stay's dates are on file (owner 2026-11-23 *a*).
function stayOf(tech, end) {
  if (end < tech.hire_date) return null;
  return { hireDate: tech.hire_date, lastDay: tech.last_day && tech.last_day >= tech.hire_date ? tech.last_day : null };
}

/**
 * Sets `minimum_week_minutes` and `minimum_week_target_minutes` on each row (a pay run row: regular_minutes,
 * overtime_minutes, pto_minutes, holiday_minutes and, for a technician with a bank, pto_bank) of a technician with a
 * minimum in this pay week, when the week has recorded work or time off and is not after their last day. Rows of
 * every other technician come back unchanged. Returns { rows, holds }: holds = Map of technician id -> reason (no
 * readable hire date). With `lock` (finalize), the technician rows are read FOR SHARE: a change of the setting or
 * the hire date waits for the finalize, or the finalize waits for it and reads the new values.
 */
async function applyMinimum(conn, rows, { start, end, lock = false }) {
  const holds = new Map();
  const ids = [...new Set(rows.map((row) => row.technician_id))];
  if (!ids.length) return { rows, holds };
  // The minimum of this pay week: the newest change on or before it (payroll_week_minimum_changes), never the setting
  // as it stands now, so a late, voided or reopened week keeps its own minimum. No change on or before it = none.
  const weekHours = new Map((await conn('payroll_week_minimum_changes')
    .whereIn('technician_id', ids)
    .where('from_week', '<=', start)
    .distinctOn('technician_id')
    .select('technician_id', 'hours')
    .orderBy([{ column: 'technician_id' }, { column: 'from_week', order: 'desc' }]))
    .filter((row) => row.hours != null)
    .map((row) => [row.technician_id, row.hours]));
  if (!weekHours.size) return { rows, holds };
  const techQuery = conn('technicians')
    .whereIn('id', [...weekHours.keys()])
    .where({ employment_type: 'w2' })
    .select('id', 'work_days',
      // A hire date the calendar code cannot read is none (held below), as Tech Rewards reads it.
      conn.raw(`${hireDateSql()} AS hire_date`),
      conn.raw("to_char(paid_week_minimum_last_day, 'YYYY-MM-DD') AS last_day"));
  if (lock) techQuery.forShare();
  const techs = new Map((await techQuery).map((row) => [row.id, { ...row, minimumHours: weekHours.get(row.id) }]));
  if (!techs.size) return { rows, holds };
  for (const tech of techs.values()) tech.stay = tech.hire_date ? stayOf(tech, end) : undefined;
  // In the week of the last day, only time off up to that day lowers the minimum (time off booked after it is not
  // on a scheduled day of the job). The bank's own per-day figures say which days it did not pay.
  // A technician with no bank was paid every booked hour: nothing is unpaid, so only a bank's rows are read.
  const inLastWeek = (tech) => Boolean(tech && tech.stay && tech.stay.lastDay && tech.stay.lastDay >= start && tech.stay.lastDay <= end);
  const lastWeekRows = rows.filter((row) => row.pto_bank && inLastWeek(techs.get(row.technician_id))).map((row) => {
    const { stay } = techs.get(row.technician_id);
    return { ...row, from: stay.hireDate && stay.hireDate > start ? stay.hireDate : start, to: stay.lastDay };
  });
  const unpaidToLastDay = await unpaidOnDays(conn, lastWeekRows, start, end);
  // Explicit unpaid leave (kind 'unpaid') lowers the minimum for any technician inside their stay bounds.
  const explicitUnpaid = await explicitUnpaidOnDays(conn, stayBoundsRows(rows, techs, start, end), start, end);
  const num = (v) => Number(v) || 0;
  const out = rows.map((row) => {
    const tech = techs.get(row.technician_id);
    if (!tech) return row;
    const bank = row.pto_bank || {};
    const paidMinutes = num(row.regular_minutes) + num(row.overtime_minutes) + num(row.pto_minutes) - num(bank.payoutMinutes) + num(row.holiday_minutes);
    // A check with no work and no time off on file in the week (a pay line alone, such as a bonus after leaving) is
    // not a week on the job: no minimum. An owner-approved 0-hour timesheet (e.g., full-week storm closure) still
    // qualifies inside the technician's stay bounds, less any explicit unpaid time off.
    if (paidMinutes + num(bank.unpaidMinutes) <= 0 && !row.approved_zero_hours) return row;
    // The hire date first: it says which stay the week and a last day on file belong to.
    if (tech.stay === undefined) {
      holds.set(row.technician_id, NO_HIRE_DATE);
      return row;
    }
    // A week before the hire date on file, or after the last day of its stay: no minimum.
    if (tech.stay === null || (tech.stay.lastDay && start > tech.stay.lastDay)) return row;
    // Unpaid time off lowers the minimum (rule a), less the hours the bank set aside as before the hire date. In the
    // week of the last day, only the hours up to it count. Explicit unpaid leave inside the stay also lowers it.
    const bankUnpaid = inLastWeek(tech)
      ? (unpaidToLastDay.get(row.technician_id) || 0)
      : Math.max(0, num(bank.unpaidMinutes) - num(bank.unpaidBeforeHireMinutes));
    const unpaidMinutes = (hundredths(bankUnpaid) + hundredths(explicitUnpaid.get(row.technician_id) || 0)) / 100;
    const minimum = minimumWeekMinutes({
      minimumHours: tech.minimumHours, weekStart: start, ...tech.stay, paidMinutes, unpaidMinutes, workDays: tech.work_days,
    });
    return { ...row, minimum_week_minutes: minimum.added, minimum_week_target_minutes: minimum.target };
  });
  return { rows: out, holds };
}

module.exports = { SCHEDULED_DAYS, NO_HIRE_DATE, minimumWeekMinutes, stayOf, unpaidOnDays, explicitUnpaidOnDays, applyMinimum };
