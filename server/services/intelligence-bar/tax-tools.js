/**
 * Intelligence Bar — Tax & Finance Tools
 * server/services/intelligence-bar/tax-tools.js
 *
 * Tools for the Tax Center page. Subsumes the AI Tax Advisor tab —
 * everything it did (run analysis, review alerts, view reports)
 * is now handled conversationally.
 */

const db = require('../../models/db');
const { pageOf } = require('./matching-totals');
const logger = require('../logger');
const { WAGE_CATEGORY, DEDUCTIBLE_SQL, loadAdvisorAlerts, formatAdvisorReport } = require('../tax-advisor-records');
const { pnlPayRunWagesLive } = require('../../config/feature-gates');
const { PAY_RUN_CATEGORY_NAME, payRunTotals, leaveOutPayRunCategory } = require('../pay-run-books');
const { dateOnlyString, diffDateOnlyDays, validDateOnly } = require('../../utils/date-only');
const { buildPnlReport, computeQuarterlyEstimate, getPeriodRange } = require('../pnl-report');
const { getIrsRate } = require('../bouncie-mileage');
const { executeDashboardTool } = require('./dashboard-tools');
const { etDateString, etParts, addETDays } = require('../../utils/datetime-et');

// ET date (Waves operates in FL; Railway server runs UTC).
function todayET() {
  return etDateString();
}

// Calendar-day diff (dueDate - today) using ET calendar dates; same-day = 0.
function daysUntil(due) {
  if (!due) return 0;
  return diffDateOnlyDays(etDateString(), dateOnlyString(due));
}

const TAX_TOOLS = [
  {
    name: 'get_tax_dashboard',
    description: `Get tax overview: YTD tax collected, total expenses, deductible amount, equipment book value, depreciation, next filing deadlines, pending advisor alerts.
Use for: "tax overview", "how's our tax situation?", "what's the tax picture?"`,
    input_schema: {
      type: 'object',
      properties: {
        year: { type: 'string', description: 'Tax year (default current year)' },
      },
    },
  },
  {
    name: 'get_expenses',
    description: `Current-year expenses through yesterday by default. Category totals include matching finalized payroll. Payroll appears separately from expense rows. Do not add it twice.
Use for: "what did we spend this month?", "show me vehicle expenses YTD", "categorize this month's expenses", "total deductible expenses"`,
    input_schema: {
      type: 'object',
      properties: {
        category: { type: 'string', description: 'Filter by expense category (e.g. vehicle, supplies, insurance, office, marketing, meals)' },
        date_from: { type: 'string' },
        date_to: { type: 'string' },
        deductible_only: { type: 'boolean', description: 'Only show tax-deductible expenses' },
        vendor: { type: 'string', description: 'Filter by vendor name' },
        sort: { type: 'string', enum: ['date', 'amount', 'category'] },
        limit: { type: 'number' },
      },
    },
  },
  {
    name: 'get_equipment_depreciation',
    description: `Get equipment register with depreciation: purchase cost, current book value, accumulated depreciation, useful life remaining, depreciation method.
Use for: "which equipment is fully depreciated?", "equipment book value", "what can we write off?", "Section 179 candidates"`,
    input_schema: {
      type: 'object',
      properties: {
        fully_depreciated: { type: 'boolean', description: 'true = only show fully depreciated items' },
        sort: { type: 'string', enum: ['book_value', 'purchase_cost', 'name', 'depreciation'] },
      },
    },
  },
  {
    name: 'get_filing_deadlines',
    description: `Get upcoming tax filing deadlines and status. Shows what's due, when, estimated amounts, and filing status.
Use for: "when's the next tax deadline?", "what filings are overdue?", "filing calendar"`,
    input_schema: {
      type: 'object',
      properties: {
        include_filed: { type: 'boolean', description: 'Include already-filed items (default false)' },
        days_ahead: { type: 'number', description: 'How far ahead to look (default 90)' },
      },
    },
  },
  {
    name: 'get_quarterly_estimate',
    description: `Calculate estimated quarterly tax payment based on current revenue, expenses, and tax rates.
Use for: "what's my estimated tax this quarter?", "quarterly payment estimate for Q2", "how much should I set aside for taxes?"`,
    input_schema: {
      type: 'object',
      properties: {
        quarter: { type: 'string', enum: ['Q1', 'Q2', 'Q3', 'Q4'], description: 'Which quarter (default: current)' },
      },
    },
  },
  {
    name: 'get_pnl',
    description: `Get the Tax page's profit & loss statement: revenue (sales tax left out), COGS, gross profit, deductible operating expenses by category, depreciation, net income. Margins are fractions of 1.
Use for: "P&L this month", "compare this quarter's profit to last quarter", "net income YTD", "where's the money going?"`,
    input_schema: {
      type: 'object',
      properties: {
        period: { type: 'string', enum: ['mtd', 'last_month', 'quarterly', 'ytd', 'annual', 'last_year'], description: 'Reporting period (default mtd). annual and last_year are both the last full calendar year.' },
      },
    },
  },
  {
    name: 'run_tax_advisor',
    description: `Build and save a fresh tax report from portal records: revenue, sales tax, expenses and upcoming filings. It adds or updates alerts for upcoming filings (the next 10 at most; one already past due is included only while an extended date on file is still ahead) and clears duplicate alerts. It does not search for law changes or savings ideas; the Tax page's own Run button does that.
Use for: "run the tax advisor", "run a fresh tax report"`,
    input_schema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'get_advisor_alerts',
    description: `Get pending tax advisor action items: savings opportunities, regulation changes, compliance alerts, deduction gaps. Filter by status (new, reviewed, acted_on, dismissed).
Use for: "any tax action items?", "pending advisor alerts", "what savings opportunities are open?"`,
    input_schema: {
      type: 'object',
      properties: {
        status: { type: 'string', enum: ['new', 'reviewed', 'acted_on', 'dismissed', 'all'], description: 'Default: new' },
      },
    },
  },
  {
    name: 'get_mileage_summary',
    description: `Get mileage tracking summary: YTD total miles, business vs personal split, the deduction (each trip at the IRS rate of its own day), today's IRS rate, monthly breakdown.
Use for: "mileage deduction so far?", "how many miles YTD?", "mileage stats"`,
    input_schema: {
      type: 'object',
      properties: {
        year: { type: 'string' },
      },
    },
  },
  {
    name: 'get_ar_aging',
    description: `Get accounts receivable aging: total outstanding, breakdown by current, 1-30, 31-60, 61-90 and over 90 days past due, top unpaid invoices.
Use for: "what's outstanding?", "accounts receivable aging", "who owes us money?", "overdue invoices"`,
    input_schema: {
      type: 'object',
      properties: {
        min_amount: { type: 'number', description: 'Minimum invoice amount to include' },
      },
    },
  },
];


// ─── EXECUTION ──────────────────────────────────────────────────

async function executeTaxTool(toolName, input) {
  try {
    switch (toolName) {
      case 'get_tax_dashboard': return await getTaxDashboard(input.year);
      case 'get_expenses': return await getExpenses(input);
      case 'get_equipment_depreciation': return await getEquipmentDepreciation(input);
      case 'get_filing_deadlines': return await getFilingDeadlines(input);
      case 'get_quarterly_estimate': return await getQuarterlyEstimate(input.quarter);
      case 'get_pnl': return await getPnl(input.period || 'mtd');
      case 'run_tax_advisor': return await runTaxAdvisor();
      case 'get_advisor_alerts': return await getAdvisorAlerts(input.status || 'new');
      case 'get_mileage_summary': return await getMileageSummary(input.year);
      case 'get_ar_aging': return await getArAging(input);
      default: return { error: `Unknown tax tool: ${toolName}` };
    }
  } catch (err) {
    logger.error(`[intelligence-bar:tax] Tool ${toolName} failed:`, err);
    return { error: err.message };
  }
}


// ─── IMPLEMENTATIONS ────────────────────────────────────────────

async function getTaxDashboard(yearInput) {
  const year = yearInput || todayET().slice(0, 4);
  const today = todayET();
  const gaps = [];
  const [snapshot, equipment, deadlines, alerts, latestReport] = await Promise.all([
    require('../tax-advisor').gatherFinancialSnapshot(gaps, year),
    db('equipment_register').where('active', true).select(
      db.raw('COUNT(*) as count'),
      db.raw('COALESCE(SUM(purchase_cost), 0) as total_cost'),
      db.raw('COALESCE(SUM(current_book_value), 0) as book_value'),
      db.raw('COALESCE(SUM(accumulated_depreciation), 0) as depreciation'),
      db.raw("COUNT(*) FILTER (WHERE current_book_value <= 0) as fully_depreciated"),
    ).first().catch(() => { gaps.push('equipment'); return null; }),

    db('tax_filing_calendar').where('due_date', '>=', today).whereNotIn('status', ['filed', 'paid', 'skipped'])
      .orderBy('due_date').limit(5).catch(() => { gaps.push('filing deadlines'); return null; }),

    loadAdvisorAlerts('new').catch(() => { gaps.push('advisor alerts'); return null; }),
    db('tax_advisor_reports').orderBy('report_date', 'desc').orderBy('created_at', 'desc').first().catch(() => { gaps.push('report history'); return null; }),
  ]);

  return {
    year, through: snapshot.windowEnd, provisional: snapshot.provisional, unavailable_sections: gaps,
    tax_collected_ytd: snapshot.ytdTaxCollected,
    ytd_revenue: snapshot.ytdRevenue,
    expenses: { total: snapshot.ytdExpenses, deductible: snapshot.ytdDeductibleExpenses, count: snapshot.expenseCount },
    equipment: equipment && {
      count: parseInt(equipment.count), total_cost: parseFloat(equipment.total_cost),
      book_value: parseFloat(equipment.book_value), depreciation: parseFloat(equipment.depreciation),
      fully_depreciated: parseInt(equipment.fully_depreciated || 0),
    },
    upcoming_deadlines: deadlines && deadlines.map(d => ({
      type: d.filing_type, title: d.title, due_date: d.due_date, status: d.status,
      amount_due: d.amount_due ? parseFloat(d.amount_due) : null,
      days_until: daysUntil(d.due_date),
    })),
    pending_alerts: alerts && alerts.length,
    latest_report: formatAdvisorReport(latestReport, true),
  };
}


async function matchingPayroll({ vendor, category }, from, through) {
  if (vendor) return null;
  const key = (category || 'payroll').trim().toLowerCase();
  const components = new Map([
    [PAY_RUN_CATEGORY_NAME.toLowerCase(), 'total'], ['payroll', 'total'], [WAGE_CATEGORY.toLowerCase(), 'total'], ['wages', 'wages'],
    ['employer taxes', 'employerTaxes'], ['payroll taxes', 'employerTaxes'],
    ['employee benefits', 'employeeBenefits'], ['retirement contributions', 'retirementContributions'],
  ]);
  const field = components.get(key) || [...components].find(([label]) => label.includes(key))?.[1];
  if (!field) return null;
  const payroll = await payRunTotals(db, from, through), total = payroll[field];
  return { category: field === 'total' ? WAGE_CATEGORY : key, total, deductible: total, count: payroll.checks };
}

async function getExpenses(input) {
  const { category, date_from, date_to, deductible_only, vendor, sort = 'date', limit: rawLimit } = input;
  const limit = Math.min(rawLimit || 30, 200);
  const today = etDateString();
  const { year, startDate, endDate } = require('../tax-advisor').reportWindow([date_from, date_to, today].find(Boolean).slice(0, 4));
  const from = date_from || startDate, through = date_to || endDate;
  if (![from, through].every(d => validDateOnly(d) && d.startsWith(year) && d <= today) || from > through)
    return { error: 'Choose dates in order within one tax year, through today at the latest.' };
  const wages = pnlPayRunWagesLive();

  let query = db('expenses').leftJoin('expense_categories', 'expenses.category_id', 'expense_categories.id')
    .whereBetween('expenses.expense_date', [from, through])
    .where('expenses.tax_year', year);

  if (wages) leaveOutPayRunCategory(query);
  if (category) query = query.whereILike('expense_categories.name', `%${category}%`);
  if (deductible_only) query = query.whereRaw(`${DEDUCTIBLE_SQL} > 0`);
  if (vendor) query = query.whereILike('expenses.vendor_name', `%${vendor}%`);

  const sortCol = { date: 'expense_date', amount: 'amount', category: 'category_name' }[sort] || 'expense_date';
  const expenses = await query.clone()
    .select('expenses.*', 'expense_categories.name as category_name', db.raw(`${DEDUCTIBLE_SQL} AS bounded_deductible`))
    .orderBy(sortCol, 'desc').limit(limit);

  // Category summary
  const byCat = await query.select('expense_categories.name', db.raw('SUM(expenses.amount) as total'),
    db.raw(`SUM(${DEDUCTIBLE_SQL}) as deductible`), db.raw('COUNT(*) as count'))
    .groupBy('expense_categories.name').orderByRaw('SUM(expenses.amount) DESC');
  const categories = byCat.map(c => ({ category: c.name || 'Uncategorized', total: Number(c.total), deductible: Number(c.deductible), count: Number(c.count) }));
  const payroll = wages ? await matchingPayroll(input, from, through) : null;
  if (payroll?.count) categories.push(payroll);
  return {
    from, through, finalized_payroll: payroll,
    expenses: expenses.map(e => ({
      id: e.id, description: e.description, amount: parseFloat(e.amount || 0),
      deductible: Number(e.bounded_deductible), category: e.category_name,
      vendor: e.vendor_name, date: e.expense_date, payment_method: e.payment_method,
    })),
    ...pageOf(byCat.reduce((sum, c) => sum + Number(c.count), 0), expenses.length), by_category: categories,
  };
}


async function getEquipmentDepreciation(input) {
  const { fully_depreciated, sort = 'book_value' } = input;

  let query = db('equipment_register').where('active', true);
  if (fully_depreciated) query = query.where('current_book_value', '<=', 0);

  const sortCol = { book_value: 'current_book_value', purchase_cost: 'purchase_cost', name: 'name', depreciation: 'accumulated_depreciation' }[sort] || 'current_book_value';
  query = query.orderBy(sortCol, sort === 'name' ? 'asc' : 'desc');

  const equipment = await query;

  return {
    equipment: equipment.map(e => ({
      name: e.name, category: e.category, purchase_date: e.purchase_date,
      purchase_cost: parseFloat(e.purchase_cost || 0), book_value: parseFloat(e.current_book_value || 0),
      depreciation: parseFloat(e.accumulated_depreciation || 0),
      method: e.depreciation_method, useful_life_years: e.useful_life_years,
      fully_depreciated: parseFloat(e.current_book_value || 0) <= 0,
      section_179_eligible: e.section_179_eligible,
    })),
    total_cost: equipment.reduce((s, e) => s + parseFloat(e.purchase_cost || 0), 0),
    total_book_value: equipment.reduce((s, e) => s + parseFloat(e.current_book_value || 0), 0),
    total_depreciation: equipment.reduce((s, e) => s + parseFloat(e.accumulated_depreciation || 0), 0),
    fully_depreciated_count: equipment.filter(e => parseFloat(e.current_book_value || 0) <= 0).length,
  };
}


async function getFilingDeadlines(input) {
  const { include_filed = false, days_ahead = 90 } = input;
  const today = etDateString();
  const cutoff = etDateString(addETDays(new Date(), days_ahead));

  let query = db('tax_filing_calendar').where('due_date', '<=', cutoff).orderBy('due_date');
  if (!include_filed) query = query.whereNotIn('status', ['filed', 'paid', 'skipped']);

  const filings = await query;

  const isDone = (f) => ['filed', 'paid', 'skipped'].includes(f.status);
  const overdue = filings.filter(f => dateOnlyString(f.due_date) < today && !isDone(f));

  const nextOpen = filings.find(f => !isDone(f)) || null;
  return {
    filings: filings.map(f => ({
      id: f.id, type: f.filing_type, title: f.title, period: f.period_label,
      due_date: f.due_date, status: f.status,
      amount_due: f.amount_due ? parseFloat(f.amount_due) : null,
      days_until: daysUntil(f.due_date),
      overdue: dateOnlyString(f.due_date) < today && !isDone(f),
    })),
    overdue_count: overdue.length,
    next_due: nextOpen ? { title: nextOpen.title, date: nextOpen.due_date, days: daysUntil(nextOpen.due_date) } : null,
  };
}


async function getQuarterlyEstimate(quarter) {
  const now = new Date();
  const { year, month } = etParts(now);
  const q = quarter || `Q${Math.floor((month - 1) / 3) + 1}`;
  const qNum = parseInt(q.replace('Q', ''));

  // SAME implementation as /admin/tax/revenue/quarterly-estimate
  // (computeQuarterlyEstimate): P&L-basis YTD revenue net of sales tax,
  // deductible expenses, elapsed-months annualization, prior 1040-ES
  // credits. The old inline version used quarter-only gross payments and
  // raw expense amounts, so this tool and the Tax page could recommend
  // materially different payments.
  const est = await computeQuarterlyEstimate(db, {
    year, qNum, today: etDateString(now),
  });

  return {
    quarter: q,
    ...est,
    estimated_state: 0, // Florida has no state income tax
    note: 'Same calculation as the Tax page quarterly estimate. Rough projection, not the IRS Form 2210 annualized-income worksheet. Assumes a flat 22% federal bracket (no standard deduction or QBI); SE tax is 15.3% on 92.35% of net earnings with 50% deducted before income tax; YTD net income (deductible expenses; sales tax excluded from revenue) is annualized over the elapsed months, and 1040-ES payments recorded as PAID (through the selected quarter) are credited. Stripe fees and equipment depreciation are subtracted, as on the P&L; depreciation counts once for the year and is not annualized. Florida has no state income tax. Consult your CPA for precise calculations.',
  };
}


async function getPnl(period) {
  const { startDate, endDate } = getPeriodRange(period);
  return { period, date_range: { from: startDate, to: endDate }, ...await buildPnlReport(db, startDate, endDate) };
}


// The same report the weekly job builds, from portal records: no AI or search charge.
// What a saved report is missing, so a partial one is never reported as done.
function partialTaxReport({ gaps = [], alerts_stored: alertsStored }) {
  const parts = ['The report was saved, but it is not complete.'];
  if (gaps.length) parts.push(`Not read or not final: ${gaps.join(', ')}.`);
  if (!alertsStored) parts.push('The filing alerts were not saved.');
  return parts.join(' ');
}

async function runTaxAdvisor() {
  const report = await require('../tax-advisor').generateWeeklyReport({ useAi: false });
  if (report.status === 'failed') return { error: 'The tax report could not be saved.' };
  return {
    success: true,
    ...(report.status === 'partial' ? { partial: true, warning: partialTaxReport(report) } : {}),
    report: {
      summary: report.executive_summary,
      compliance_alerts: report.compliance_alerts.length,
      records_not_read: report.gaps,
    },
    note: 'Fresh report saved. It is on the Tax page.',
  };
}


async function getAdvisorAlerts(status) {
  const visible = await loadAdvisorAlerts();
  const matching = visible.filter((a) => status === 'all' || a.status === status);
  const alerts = [...matching].sort((a, b) => new Date(b.created_at) - new Date(a.created_at)).slice(0, 20);
  const countMap = {};
  for (const a of visible) countMap[a.status] = (countMap[a.status] || 0) + 1;

  return {
    alerts: alerts.map(a => ({
      id: a.id, type: a.alert_type, priority: a.priority, title: a.title,
      description: a.description, estimated_savings: a.estimated_savings ? parseFloat(a.estimated_savings) : null,
      status: a.status, created: a.created_at,
    })),
    counts: countMap,
    ...pageOf(matching.length, alerts.length),
  };
}


async function getMileageSummary(yearInput) {
  const year = yearInput || String(etParts().year);
  const trips = () => db('mileage_log').whereBetween('trip_date', [`${year}-01-01`, `${year}-12-31`]);

  const [stats, monthly] = await Promise.all([
    trips().select(
      db.raw('COALESCE(SUM(distance_miles), 0) as total_miles'),
      db.raw("COALESCE(SUM(distance_miles) FILTER (WHERE purpose = 'business'), 0) as business_miles"),
      db.raw("COALESCE(SUM(distance_miles) FILTER (WHERE purpose = 'personal'), 0) as personal_miles"),
      // Saved on each trip at that day's IRS rate, which can change mid-year. The Tax page adds up the same column.
      db.raw('COALESCE(SUM(deduction_amount), 0) as deduction'),
      db.raw('COUNT(*) as entries'),
    ).first(),
    trips().select(db.raw("TO_CHAR(trip_date, 'YYYY-MM') as month"), db.raw('SUM(distance_miles) as miles'))
      .groupByRaw("TO_CHAR(trip_date, 'YYYY-MM')").orderBy('month'),
  ]);

  return {
    year,
    total_miles: parseFloat(stats.total_miles),
    business_miles: parseFloat(stats.business_miles),
    personal_miles: parseFloat(stats.personal_miles),
    irs_rate_today: getIrsRate(etDateString()) || null,
    estimated_deduction: Math.round(parseFloat(stats.deduction)),
    entries: parseInt(stats.entries),
    monthly: monthly.map(m => ({ month: m.month, miles: parseFloat(m.miles || 0) })),
  };
}


async function getArAging({ min_amount = 0 }) {
  const owed = await executeDashboardTool('get_outstanding_balances', { min_amount });
  if (owed.error) return owed;
  return {
    total_outstanding: Math.round(owed.total_outstanding),
    invoice_count: owed.invoice_count,
    aging: {
      current: Math.round(owed.aging.current),
      '1_30_days': Math.round(owed.aging.days_30),
      '31_60_days': Math.round(owed.aging.days_60),
      '61_90_days': Math.round(owed.aging.days_90),
      over_90_days: Math.round(owed.aging.over_90),
    },
    top_balances: owed.top_balances.slice(0, 10).map(({ customer, payer, tier, amount, status, due_date, phone }) => ({ customer, payer, tier, amount, status, due_date, phone })),
  };
}


module.exports = { TAX_TOOLS, executeTaxTool };
