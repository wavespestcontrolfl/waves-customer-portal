/**
 * Buyer view: the six numbers a buyer of the business asks about, read for GET /api/admin/dashboard/buyer-view.
 * Read-only: sends nothing, charges nothing, writes nothing.
 *
 * Five of the six come from the stored monthly snapshots (monthly-financial-snapshot.js and its buyer columns, written on
 * the 2nd of each month) over the newest 12 stored months. A month whose column is NULL (a row stored before the column
 * existed, or a figure that could not be worked out) is left out of that metric's sums and counted in monthsCounted, so
 * a partial figure says it is partial. "Plan revenue kept" is a live query. Each metric carries its basis in plain words.
 */
const { etDateString, addETDays } = require('../utils/datetime-et');
const { dateOnlyString } = require('../utils/date-only');
const { monthOffset, monthWindow } = require('./monthly-financial-snapshot');
const { excludeInternalTestCustomers } = require('./mrr-breakdown');
const { ownerForSnapshot, ownerFieldMinutes, PLAN_START_SQL, PLAN_VISIT_SQL, planVisitJoins } = require('./monthly-snapshot-buyer-columns');

const WINDOW_MONTHS = 12;
const HOURS_WEEKS = 12;
// Prior 12-month growth needs at least half a year of non-zero cash months in
// the earlier run — a near-empty pre-portal baseline (e.g. one $267 month)
// otherwise produces a meaningless +36,000% growth spike.
const MIN_PRIOR_ACTIVE_MONTHS = 6;

const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};
const round1 = (n) => Math.round(n * 10) / 10;
const round2 = (n) => Math.round(n * 100) / 100;
const ratio = (top, bottom) => (bottom > 0 ? top / bottom : null);
const pctOf = (top, bottom) => {
  const r = ratio(top, bottom);
  return r == null ? null : round1(r * 100);
};
// Month arithmetic on numbers only: 'YYYY-MM-DD' -> year x 12 + month index.
const monthIndexOf = (month) => Number(String(month).slice(0, 4)) * 12 + Number(String(month).slice(5, 7)) - 1;

/** Sum of `column` over the rows that have it (non-null), and how many rows that was. */
function sumColumn(rows, column) {
  let total = 0;
  let months = 0;
  for (const row of rows) {
    if (row[column] == null) continue;
    total += num(row[column]);
    months += 1;
  }
  return { total, months };
}

/** The newest 12 stored months (the window) and the 12 before them (prior), oldest first, picked by month number. */
function splitWindows(rows) {
  if (!rows.length) return { window: [], prior: [] };
  const latest = Math.max(...rows.map((r) => monthIndexOf(r.month)));
  const inRange = (row, from, to) => monthIndexOf(row.month) >= from && monthIndexOf(row.month) <= to;
  const sorted = [...rows].sort((a, b) => monthIndexOf(a.month) - monthIndexOf(b.month));
  return {
    window: sorted.filter((r) => inRange(r, latest - (WINDOW_MONTHS - 1), latest)),
    prior: sorted.filter((r) => inRange(r, latest - (2 * WINDOW_MONTHS - 1), latest - WINDOW_MONTHS)),
  };
}

/** How many stored months counted an owner time allowance (the column > 0): the historical fact, from the stored rows. */
function timeCounted(what, window, allowanceColumn) {
  const counted = window.filter((r) => num(r[allowanceColumn]) > 0).length;
  return `Owner ${what} was counted in ${counted} of ${window.length} stored months.`;
}

/**
 * The rate in Settings now, a separate line from what the months counted: a placeholder until the owner sets a final one, worded
 * from the stored value. `rates.available` false = the settings read failed, which says nothing about the stored months.
 */
function currentRateNote(what, rates, key) {
  if (!rates || rates.available === false) return `Current ${what}: unavailable.`;
  const rate = Number(rates[key]);
  if (!(rate > 0)) return `Current ${what}: none set now.`;
  return `Current ${what}: $${rate} an hour, a placeholder, not a final rate.`;
}

function revenueMetric({ window, prior }) {
  const now = sumColumn(window, 'cash_revenue');
  const before = sumColumn(prior, 'cash_revenue');
  const complete = now.months === WINDOW_MONTHS && before.months === WINDOW_MONTHS;
  const priorActiveMonths = prior.filter((r) => r.cash_revenue != null && num(r.cash_revenue) > 0).length;
  const priorBaselineValid = before.total > 0 && priorActiveMonths >= MIN_PRIOR_ACTIVE_MONTHS;
  let growthUnavailableReason = null;
  if (!complete) growthUnavailableReason = 'needs_24_months';
  else if (!priorBaselineValid) growthUnavailableReason = 'prior_incomplete';
  return {
    value: round2(now.total),
    priorValue: round2(before.total),
    growthPct: complete && priorBaselineValid ? round1((now.total / before.total - 1) * 100) : null,
    growthUnavailableReason,
    monthsCounted: now.months,
    priorMonthsCounted: before.months,
    priorActiveMonths,
    basis: 'Cash revenue from the books (P&L): money received less refunds and sales tax, summed over the newest 12 stored months. '
      + `Growth compares them with the 12 months before, and is blank unless both runs are 12 full months and the earlier 12 months have at least ${MIN_PRIOR_ACTIVE_MONTHS} months with revenue.`,
  };
}

function recurringMetric({ window }) {
  // Both sides come from the same stored month (recurring_revenue and eligible_job_revenue are written in one snapshot), and only
  // months that have both count.
  const both = window.filter((r) => r.recurring_revenue != null && r.eligible_job_revenue != null);
  const recurring = sumColumn(both, 'recurring_revenue');
  const mature = sumColumn(both, 'recurring_mature_revenue');
  const total = sumColumn(both, 'eligible_job_revenue');
  return {
    share: pctOf(recurring.total, total.total),
    matureShareOfRecurring: pctOf(mature.total, recurring.total),
    matureShareOfRevenue: pctOf(mature.total, total.total),
    recurringRevenue: round2(recurring.total),
    monthsCounted: recurring.months,
    basis: 'Visit revenue from plan customers over the revenue of all completed visits, same months, test accounts left out of both '
      + '(both stored together when the month was written). A visit is plan revenue when it is its own recurring series or belongs to an '
      + 'annual-prepay term; or, unless it is an identifiable one-time job (a one-time or inspection service), when it is a visit of a '
      + 'recurring series or the customer was a paying member that day (the tier recorded on the visit, else a real WaveGuard tier '
      + 'held from the day the plan started until the customer churned). "Mature" = plans at least 12 months old at the start of the month: plan age '
      + 'is the earliest recurring-series visit or prepay term, and only a customer with a tier and no such record uses their customer-since '
      + 'date. Visit revenue is job-costing\'s figure for each visit (annual-prepay visits at their prepay share), not cash.',
  };
}

function grossMarginMetric({ window }, rates = {}) {
  // Book margin is total book gross profit (dollars) over total cash revenue of the same months, so a month with no or
  // negative revenue still carries its profit or loss and never drops out of the year.
  const profit = sumColumn(window, 'book_gross_profit');
  const revenue = sumColumn(window.filter((r) => r.book_gross_profit != null), 'cash_revenue');
  // Per-job margin is the same shape: total job profit over total completed-visit revenue, over months that stored the profit.
  const jobProfit = sumColumn(window, 'job_gross_profit');
  const jobRevenue = sumColumn(window.filter((r) => r.job_gross_profit != null), 'completed_job_revenue');
  return {
    bookPct: pctOf(profit.total, revenue.total),
    bookGrossProfit: round2(profit.total),
    bookMonthsCounted: profit.months,
    perJobAtStandardPct: pctOf(jobProfit.total, jobRevenue.total),
    perJobMonthsCounted: jobProfit.months,
    basis: 'From the books: cash revenue less cost-of-goods expenses (supplies, materials, chemicals), less pay-run wages when the '
      + 'P&L counts them, less the owner\'s field wage; total over the months, divided by their total revenue. Per job, at standard '
      + 'minutes: completed-visit revenue less job costs where on-site time is the standard 25 minutes for pest and 20 for lawn '
      + 'plus drive (the dashboard tile\'s formula: total job profit over total job revenue of the months, a month with no revenue still counting its loss). '
      + `${timeCounted('field time', window, 'owner_field_allowance')} ${currentRateNote('owner field wage', rates, 'fieldHourly')}`,
  };
}

function ownerProfitMetric({ window }, rates = {}) {
  const paid = window.filter((r) => r.owner_paid_profit != null);
  const profit = sumColumn(paid, 'owner_paid_profit');
  const revenue = sumColumn(paid, 'cash_revenue');
  const sde = sumColumn(window, 'sde');
  const officeMonths = window.filter((r) => num(r.owner_allowance) > 0).length;
  const fieldMonths = window.filter((r) => num(r.owner_field_allowance) > 0).length;
  // Counted months whose profit lacks the owner's office or field pay: there the margin is overstated.
  const missingMonths = window.filter((r) => r.owner_paid_profit != null
    && !(num(r.owner_allowance) > 0 && num(r.owner_field_allowance) > 0)).length;
  return {
    marginPct: pctOf(profit.total, revenue.total),
    ownerPaidProfit: round2(profit.total),
    sde: round2(sde.total),
    // The same months as ownerPaidProfit, so EBITDA less the two pays is that profit.
    ebitda: round2(sumColumn(paid, 'sde').total),
    fieldPay: round2(sumColumn(paid, 'owner_field_allowance').total),
    officePay: round2(sumColumn(paid, 'owner_allowance').total),
    monthsCounted: profit.months,
    sdeMonthsCounted: sde.months,
    ownerPay: { officeMonths, fieldMonths, months: window.length, missingMonths },
    basis: 'EBITDA (P&L net income with depreciation, interest and the owner\'s home costs added back) less the owner\'s own time: office hours x office rate '
      + 'and field hours x field wage. The books hold no pay for the owner. SDE is the same EBITDA before any owner pay. '
      + `${timeCounted('office time', window, 'owner_allowance')} ${timeCounted('field time', window, 'owner_field_allowance')} `
      + `${currentRateNote('owner office rate', rates, 'officeHourly')} ${currentRateNote('owner field wage', rates, 'fieldHourly')}`,
  };
}

function officeCostMetric({ window }, rates = {}) {
  const cost = sumColumn(window, 'office_cost');
  const stops = sumColumn(window, 'paid_stops');
  const revenue = sumColumn(window, 'cash_revenue');
  return {
    perStop: stops.total > 0 ? round2(cost.total / stops.total) : null,
    pctOfRevenue: pctOf(cost.total, revenue.total),
    officeCost: round2(cost.total),
    paidStops: stops.total,
    monthsCounted: cost.months,
    basis: 'Office cost (ledger office categories plus the owner\'s office time) summed over the 12 months, over paid stops '
      + '(sum over sum, not an average of months), and over cash revenue. '
      + `${timeCounted('office time', window, 'owner_allowance')} ${currentRateNote('owner office rate', rates, 'officeHourly')}`,
  };
}

/**
 * Where a month's revenue went, in dollars that add up to it, from the stored columns: the owner's two pay allowances, job
 * costs (cost-of-goods and pay-run wages), office costs, profit, and `other` for the rest (vehicles, insurance, marketing).
 * Null when a column is missing, or when a part is below zero because the books put a cost in two places.
 */
function monthSpend(row) {
  const columns = ['cash_revenue', 'book_gross_profit', 'owner_field_allowance', 'owner_allowance', 'office_cost', 'owner_paid_profit'];
  if (columns.some((column) => row[column] == null)) return null;
  const [revenue, gross, fieldPay, officePay, office, profit] = columns.map((column) => num(row[column]));
  const spend = {
    fieldPay, jobs: round2(revenue - gross - fieldPay), officePay, office: round2(office - officePay), other: round2(gross - office - profit),
  };
  return Object.values(spend).some((amount) => amount < 0) ? null : { ...spend, profit };
}

/**
 * One row per stored month of the window, oldest first, for the scorecard trend lines. Each figure is that single month's
 * own, on the same columns and formula as the 12-month metric above it; a month that did not store a column is null there.
 */
function monthlySeries({ window }) {
  return window.map((r) => ({
    month: r.month,
    revenue: r.cash_revenue == null ? null : round2(num(r.cash_revenue)),
    recurringSharePct: r.recurring_revenue == null || r.eligible_job_revenue == null
      ? null : pctOf(num(r.recurring_revenue), num(r.eligible_job_revenue)),
    grossMarginPct: r.book_gross_profit == null ? null : pctOf(num(r.book_gross_profit), num(r.cash_revenue)),
    ownerProfitPct: r.owner_paid_profit == null ? null : pctOf(num(r.owner_paid_profit), num(r.cash_revenue)),
    ownerPayCounted: num(r.owner_allowance) > 0 && num(r.owner_field_allowance) > 0,
    spend: monthSpend(r),
  }));
}

/** Plan-revenue-kept windows from today: the 12 closed months, and the 12 before them, as { start, end } calendar dates. */
function keptWindows(now) {
  return {
    current: { start: monthOffset(now, -12), end: monthWindow(monthOffset(now, -1)).endDate },
    then: { start: monthOffset(now, -24), end: monthWindow(monthOffset(now, -13)).endDate },
  };
}

/**
 * Plan revenue kept: customers whose plan began before the earlier 12 closed months (PLAN_START_SQL) and who had plan revenue
 * in them; what each paid in plan revenue then (PLAN_VISIT_SQL, judged on each visit's own date, so a customer whose tier was
 * cleared when they left still counts), against what each pays in plan revenue in the latest 12 closed months, capped at the
 * earlier amount. Only plan revenue is counted on both sides, so a one-time job after a cancelled plan never offsets the loss.
 * Pays: sum of capped / sum of earlier.
 */
async function planRevenueKept(db, now) {
  const { current, then } = keptWindows(now);
  const inEarlier = 'sr.service_date BETWEEN ?::date AND ?::date';
  const per = planVisitJoins(db('service_records as sr').join('customers as c', 'c.id', 'sr.customer_id'))
    .whereBetween('sr.service_date', [then.start, current.end])
    .whereNotNull('sr.revenue')
    .whereRaw(`${PLAN_START_SQL} <= ?::date`, [then.start])
    .modify(excludeInternalTestCustomers(db))
    .groupBy('sr.customer_id')
    .select(
      'sr.customer_id',
      db.raw(`SUM(sr.revenue) FILTER (WHERE ${PLAN_VISIT_SQL} AND ${inEarlier}) AS then_revenue`, [then.start, then.end]),
      db.raw(`SUM(sr.revenue) FILTER (WHERE ${PLAN_VISIT_SQL} AND sr.service_date BETWEEN ?::date AND ?::date) AS now_revenue`, [current.start, current.end]),
    );
  const row = await db.from(per.as('per'))
    .where('per.then_revenue', '>', 0)
    .select(
      db.raw('COUNT(*)::int AS customers'),
      db.raw('COALESCE(SUM(per.then_revenue), 0)::text AS then_total'),
      db.raw('COALESCE(SUM(LEAST(GREATEST(COALESCE(per.now_revenue, 0), 0), per.then_revenue)), 0)::text AS kept_total'),
    )
    .first();
  const thenTotal = num(row && row.then_total);
  return {
    pct: pctOf(num(row && row.kept_total), thenTotal),
    customers: num(row && row.customers),
    thenRevenue: round2(thenTotal),
    keptRevenue: round2(row && row.kept_total),
    windows: { earlier: then, latest: current },
    basis: 'Customers whose plan began before the 12 months ending '
      + `${then.end}: their plan revenue in those 12 months, against their plan revenue in the 12 months ending `
      + `${current.end}, never counting more than the earlier amount. Plan revenue only on both sides (one-time jobs are left out); `
      + 'a customer who left counts as 0 now. Blank until there are plan customers that old.',
  };
}

/** The owner's field hours a week over the last 12 weeks (standard minutes), or null when the owner is not resolvable. */
async function ownerHoursPerWeek(db, now) {
  const owner = await ownerForSnapshot(db);
  if (!owner) return { value: null, available: false };
  const end = etDateString(now);
  const start = etDateString(addETDays(now, -(HOURS_WEEKS * 7 - 1)));
  const { minutes } = await ownerFieldMinutes(db, owner.id, start, end);
  return { value: round1(minutes / 60 / HOURS_WEEKS), available: true, window: { start, end } };
}

/** Each metric runs alone: a failure is { error } for that one tile, never a failed response. */
const TOP_CUSTOMERS = 10;

/**
 * How much of the money received over the stored months came from the ten biggest customers. Each payment counts less what was given back on
 * it, whenever that was: this compares customers with each other and does not add up to the books' revenue. Test accounts left out.
 */
async function topCustomers(db, window) {
  if (!window.length) return { pct: null, customers: 0 };
  const from = monthWindow(window[0].month).startDate;
  const to = monthWindow(window[window.length - 1].month).endDate;
  const rows = await db('payments as p')
    .join('customers as c', 'c.id', 'p.customer_id')
    .modify(excludeInternalTestCustomers(db))
    .whereIn('p.status', ['paid', 'refunded', 'disputed'])
    .whereRaw("COALESCE(p.metadata->>'source', '') <> 'invoice_refund'")
    .whereBetween('p.payment_date', [from, to])
    .groupBy('p.customer_id')
    .havingRaw('SUM(p.amount - COALESCE(p.refund_amount, 0)) > 0')
    .select(db.raw('SUM(p.amount - COALESCE(p.refund_amount, 0))::text as total'));
  const totals = rows.map((r) => num(r.total)).sort((a, b) => b - a);
  const sum = (list) => list.reduce((total, amount) => total + amount, 0);
  return { pct: totals.length > TOP_CUSTOMERS ? pctOf(sum(totals.slice(0, TOP_CUSTOMERS)), sum(totals)) : null, customers: totals.length };
}

async function settled(label, logger, work) {
  try {
    return await work();
  } catch (err) {
    logger.error(`[buyer-view] ${label} failed: ${err.message}`);
    return { error: 'unavailable' };
  }
}

async function getBuyerView({ db = require('../models/db'), now = new Date(), logger = require('./logger') } = {}) {
  const rows = (await db('monthly_financial_snapshots').orderBy('month', 'desc').limit(2 * WINDOW_MONTHS))
    .map((r) => ({ ...r, month: dateOnlyString(r.month) }));
  const windows = splitWindows(rows);
  const latest = windows.window[windows.window.length - 1] || null;
  // The owner rates in effect now, so each basis names the stored value (a placeholder until the owner sets a final one).
  const financials = await settled('owner rates', logger, () => db('company_financials')
    .orderBy('effective_date', 'desc').first('owner_office_hourly_rate', 'owner_field_hourly_rate'));
  const rates = {
    available: !(financials && financials.error),
    officeHourly: financials && !financials.error ? financials.owner_office_hourly_rate : null,
    fieldHourly: financials && !financials.error ? financials.owner_field_hourly_rate : null,
  };
  const [kept, hours, top] = await Promise.all([
    settled('plan revenue kept', logger, () => planRevenueKept(db, now)),
    settled('owner hours', logger, () => ownerHoursPerWeek(db, now)),
    settled('top customers', logger, () => topCustomers(db, windows.window)),
  ]);
  return {
    asOf: etDateString(now),
    months: { count: windows.window.length, from: windows.window[0] ? windows.window[0].month : null, to: latest ? latest.month : null },
    revenue: revenueMetric(windows),
    recurring: recurringMetric(windows),
    planRevenueKept: kept,
    topCustomers: top,
    grossMargin: grossMarginMetric(windows, rates),
    ownerProfit: ownerProfitMetric(windows, rates),
    officeCost: officeCostMetric(windows, rates),
    series: monthlySeries(windows),
    ownerRates: rates,
    ownerFieldHoursPerWeek: hours,
    prepaidOwed: latest && latest.prepaid_owed != null
      ? {
        value: round2(latest.prepaid_owed),
        month: latest.month,
        basis: 'Annual-prepay money collected by month end for visits not yet done. A term\'s coverage status is read as of the day the '
          + 'month was stored, and no refund history is kept, so an older month stored later may differ from what it would have shown then.',
      }
      : null,
    pnlIncompleteMonths: windows.window.filter((r) => r.pnl_complete === false).map((r) => r.month),
  };
}

module.exports = {
  getBuyerView,
  planRevenueKept,
  ownerHoursPerWeek,
  topCustomers,
  splitWindows,
  sumColumn,
  revenueMetric,
  recurringMetric,
  grossMarginMetric,
  ownerProfitMetric,
  officeCostMetric,
  monthlySeries,
  monthSpend,
  timeCounted,
  currentRateNote,
  keptWindows,
  MIN_PRIOR_ACTIVE_MONTHS,
};
