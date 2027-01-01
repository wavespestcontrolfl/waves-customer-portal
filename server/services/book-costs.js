/**
 * What the business costs, line by line, from the books. The Costs screen (Settings) and the Dashboard's EBITDA card both
 * read these lines, so the two always agree: revenue less every line is monthly-snapshot-buyer-columns.js ebitdaOf, the
 * EBITDA the buyer view stores. Each expense category is in one line, or is left out of EBITDA, but for advertising: what
 * Google and Facebook charged is "Ads", and the rest of the category (a van wrap, dues, stickers) is "Other marketing".
 */
const { buildPnlReport, COGS_CATEGORIES } = require('./pnl-report');
const { ebitdaOf, homeShare, NOT_IN_EBITDA, SHARED_WITH_HOME } = require('./monthly-snapshot-buyer-columns');
const { addETDays, etDateString, etMonthStart, etMonthEnd } = require('../utils/datetime-et');
const { dateOnlyString } = require('../utils/date-only');

const MONTHS = 12;
const SOFTWARE = ['Software & Technology', 'AI Tools'];
const ADVERTISING = 'Advertising & Marketing';
// How the bank names a charge from an ad platform: GOOGLE *ADS3393936713, Google ADS3393936713, ADS7636809139, FACEBK *ABC123.
const AD_CHARGE = /\bADS\d{6,}|\bgoogle \*?ads\b|\bfacebk\b|\b(facebook|meta) ?(ads|platforms)\b/i;
const LABELS = {
  ads: 'Ads',
  Utilities: 'Phone and internet',
  [ADVERTISING]: 'Other marketing',
  'Vehicle Expenses': 'Van gas and upkeep',
  'Rent & Lease': 'Rent',
  'Stripe Processing Fees (synced)': 'Card fees',
  Interest: 'Interest and van loan',
  'Home Office': 'Home rent and bills',
};
// The scheduled jobs that feed or watch a line, by their job_health name. Every booked line comes in through the bank sync.
const BANK_SYNC = ['plaid-bank-sync', 'Bank sync'];
const JOBS = {
  supplies: [BANK_SYNC, ['purchase-receipt-restock', 'Receipt reader'], ['weekly-buy-list', 'Buy list'], ['vendor-order-dispatch', 'Vendor orders']],
  software: [BANK_SYNC, ['llm-cost-check', 'AI cost check']],
  ads: [BANK_SYNC, ['google-ads-sync', 'Google Ads sync']],
  'Vehicle Expenses': [BANK_SYNC, ['bouncie-mileage-auto-match', 'Mileage sync']],
  payroll: [],
  'Stripe Processing Fees (synced)': [],
};

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const lineKey = (category) => (SOFTWARE.includes(category) ? 'software' : category);
const isAdCharge = (row) => row.category === ADVERTISING && AD_CHARGE.test(`${row.vendor_name || ''} ${row.description || ''}`);
const adSpendOf = (rows) => rows.filter(isAdCharge).reduce((sum, row) => sum + Number(row.amount), 0);
const lineOf = (key, amount, label = LABELS[key] || key) => ({ key, label, amount: round2(amount) });

/** { revenue, ebitda, marginPct, lines, leftOut } of one P&L and its charges. Lines are biggest first and add up to revenue less EBITDA. */
function bookLines(pnl, rows) {
  const totals = new Map();
  const left = new Map();
  const add = (map, key, amount) => map.set(key, (map.get(key) || 0) + amount);
  for (const category of pnl.operatingExpenses.categories) {
    const { name, amount } = category;
    const home = homeShare(category);
    if (NOT_IN_EBITDA.includes(name)) add(left, name, amount);
    else add(totals, lineKey(name), amount - home);
    if (home > 0) add(left, 'Home Office', home);
  }
  const ads = adSpendOf(rows);
  if (ads !== 0) {
    add(totals, 'ads', ads);
    add(totals, ADVERTISING, -ads);
  }
  const leftOut = [...left].map(([key, amount]) => lineOf(key, amount)).sort((a, b) => b.amount - a.amount);
  const lines = [
    lineOf('supplies', pnl.cogs.materials, 'Job supplies'),
    lineOf('payroll', pnl.cogs.labor, 'Payroll'),
    ...[...totals].map(([key, amount]) => (key === 'software' ? lineOf(key, amount, 'Software and AI') : lineOf(key, amount))),
  ].filter((line) => line.amount !== 0).sort((a, b) => b.amount - a.amount);
  const revenue = round2(pnl.revenue.total);
  const ebitda = ebitdaOf(pnl);
  return { revenue, ebitda, marginPct: revenue > 0 ? Math.round((ebitda / revenue) * 1000) / 10 : null, lines, leftOut };
}

/** The first and last day a month's costs are read for: a month still running stops today. Null for a month outside the last 12. */
function monthRange(month, now = new Date()) {
  const latest = etMonthStart(now);
  const start = month ? `${month}-01` : latest;
  if (!/^\d{4}-(0[1-9]|1[0-2])-01$/.test(start) || start > latest || start < etMonthStart(now, 1 - MONTHS)) return null;
  const running = start === latest;
  return { start, end: running ? etDateString(now) : etMonthEnd(new Date(`${start}T17:00:00Z`)), running };
}

/** What to say while the synced refunds and card fees lag, which makes EBITDA read high. A running month is fine with yesterday's sync. */
function feesWarning({ complete, lastBalanceSyncAt }, running, now) {
  if (!lastBalanceSyncAt) return 'Refunds and card fees are missing. Sync them in Banking.';
  const fresh = running && etDateString(new Date(lastBalanceSyncAt)) >= etDateString(addETDays(now, -1));
  return complete || fresh ? null : 'Refunds and card fees are not up to date. Sync them in Banking.';
}

/** The EBITDA card's month so far. */
async function getBookEbitda(db, now = new Date()) {
  const { start, end } = monthRange(null, now);
  const [pnl, rows] = await Promise.all([buildPnlReport(db, start, end), chargesQuery(db, start, end)]);
  return { ...bookLines(pnl, rows), warning: feesWarning(pnl.coverage, true, now), period: { from: start, to: end } };
}

const chargesQuery = (db, start, end) => db('expenses')
  .leftJoin('expense_categories', 'expenses.category_id', 'expense_categories.id')
  .whereBetween('expenses.expense_date', [start, end])
  .orderBy([{ column: 'expenses.amount', order: 'desc' }, { column: 'expenses.id' }])
  .select('expenses.id', 'expenses.category_id', 'expenses.amount', 'expenses.tax_deductible_amount', 'expenses.expense_date', 'expenses.vendor_name', 'expenses.description', 'expense_categories.name as category');

const softwareQuery = (db, start, end) => db('expenses')
  .join('expense_categories', 'expenses.category_id', 'expense_categories.id')
  .whereIn('expense_categories.name', SOFTWARE)
  .whereBetween('expenses.expense_date', [start, end])
  .select(db.raw("to_char(expenses.expense_date, 'YYYY-MM') as month"), db.raw('SUM(expenses.amount)::text as amount'))
  .groupByRaw("to_char(expenses.expense_date, 'YYYY-MM')");

/** The jobs that look after a line and have run at least once: { name, failing }. */
function jobsOf(key, health) {
  return (JOBS[key] || [BANK_SYNC])
    .filter(([job]) => health.has(job))
    .map(([job, name]) => ({ name, failing: health.get(job) > 0 }));
}

/** The charges in each line, by line key. A bill shared with home is in two lines, each with its own part. */
function chargesByLine(rows) {
  const charges = new Map();
  const add = (key, row, amount) => {
    if (amount === 0) return;
    if (!charges.has(key)) charges.set(key, []);
    charges.get(key).push({ id: row.id, name: row.vendor_name || row.description, amount, date: dateOnlyString(row.expense_date), categoryId: row.category_id });
  };
  for (const row of rows) {
    const category = row.category || 'Uncategorized';
    const amount = Number(row.amount);
    const business = category === SHARED_WITH_HOME ? Math.min(amount, Math.max(0, Number(row.tax_deductible_amount ?? amount))) : amount;
    const key = isAdCharge(row) ? 'ads' : lineKey(category);
    add(COGS_CATEGORIES.includes(category) ? 'supplies' : key, row, business);
    add('Home Office', row, round2(amount - business));
  }
  return charges;
}

/** The Costs screen: one month's lines with the charges in each, and twelve months of software spending. */
async function getBookCosts(db, range, now = new Date()) {
  const jobNames = [...new Set(Object.values(JOBS).flat().map(([job]) => job))];
  const months = Array.from({ length: MONTHS }, (_, i) => etMonthStart(now, i - MONTHS + 1).slice(0, 7));
  const [pnl, rows, spend, jobs] = await Promise.all([
    buildPnlReport(db, range.start, range.end),
    chargesQuery(db, range.start, range.end),
    softwareQuery(db, `${months[0]}-01`, etDateString(now)),
    db('job_health').whereIn('job_name', jobNames).select('job_name', 'consecutive_failures'),
  ]);
  const health = new Map(jobs.map((j) => [j.job_name, Number(j.consecutive_failures)]));
  const charges = chargesByLine(rows);
  const withCharges = (line) => ({ ...line, charges: charges.get(line.key) || [], jobs: jobsOf(line.key, health) });
  const books = bookLines(pnl, rows);
  const spent = new Map(spend.map((s) => [s.month, Number(s.amount)]));
  return {
    ...books,
    warning: feesWarning(pnl.coverage, range.running, now),
    month: range.start.slice(0, 7),
    running: range.running,
    months,
    lines: books.lines.map(withCharges),
    leftOut: books.leftOut.map(withCharges),
    software: months.map((month) => ({ month, amount: spent.get(month) || 0 })),
  };
}

module.exports = { bookLines, monthRange, getBookEbitda, getBookCosts };
