'use strict';

/**
 * What the business costs and what each service makes, held against a second record (owner 2026-12-28). Part of number-checks.js:
 * the same shape, the same 5:30 AM email. Each reader is the screen's own code, never a copy of its query. A line names services,
 * dates and expense categories, never a customer.
 */
const { addETDays, etDateString, etMonthStart } = require('../utils/datetime-et');
const { dateOnlyString } = require('../utils/date-only');
const { whereNotInternalTestCustomer } = require('./internal-test-customers');
const { getRealMargins, finished, NO_PRODUCTS_EXPECTED } = require('./real-margins');
const { movedMonths } = require('./margin-days');
const { monthRange, getBookCosts } = require('./book-costs');
const { OFFICE_CATEGORIES } = require('./monthly-financial-snapshot');

// Every other expense category, left out of office cost on purpose. One in neither list is reported, so new money is never dropped
// unseen. Rent is in neither: nobody has said yet whether it is an office cost.
const NOT_OFFICE = [
  'Home Office', 'Interest', 'Depreciation', // the owner's home, and not running costs
  'Supplies', 'Tools & Equipment', 'Uniforms', 'Vehicle Expenses', 'Contract Labor', 'Insurance', 'Repairs & Maintenance', 'Travel', // the field
  'Advertising & Marketing', 'Commissions & Fees', 'Meals & Entertainment', 'Taxes & Licenses', 'Training & Education',
  'Payroll (counted from pay runs)',
];
const NOT_BOOKED_AS_EXPENSES = ['payroll', 'Stripe Processing Fees (synced)']; // lines of the Costs screen from other records
const NEAR_CENTS = 100; // each screen rounds on its own
const PRODUCT_CHECK_DAYS = 7;

const cents = (dollars) => Math.round(Number(dollars) * 100);
const usd = (dollars) => `$${Number(dollars).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const total = (list, valueOf) => list.reduce((sum, item) => sum + cents(valueOf(item)), 0) / 100;
const apart = (a, b) => Math.abs(cents(a) - cents(b)) > NEAR_CENTS;
const some = (names) => `${names.slice(0, 3).join(', ')}${names.length > 3 ? ` and ${names.length - 3} more` : ''}`;
const answer = (name, wrong, fine) => ({ off: wrong.length > 0, line: `${name}: ${wrong.length ? wrong.join('; ') : fine}.` });
// The newest month the 5:35 AM job has stored by now: it writes the month just closed on the 2nd, after this check.
const lastMonth = (now) => etMonthStart(addETDays(now, -2), -1).slice(0, 7);
const costsScreen = (conn, now) => getBookCosts(conn, monthRange(lastMonth(now), now), now);

// The month's office bills on the Margins screen, on the Costs screen (through the P&L), and in the month the 5:35 AM job stored.
async function officeCost(conn, now) {
  const month = lastMonth(now);
  const [margins, costs, stored] = [await getRealMargins(conn, { now }), await costsScreen(conn, now), await conn('monthly_financial_snapshots').where({ month: `${month}-01` }).first()];
  if (!stored || margins.office?.month !== month) return { off: true, line: `Office cost in ${month}: the month was not saved.` };
  const screens = {
    Margins: total([margins.office.bills, margins.office.onVisits], (part) => part),
    Costs: total(costs.lines.filter((line) => line.key === 'software' || OFFICE_CATEGORIES.includes(line.key)), (line) => line.amount),
    'the saved month': total([stored.office_cost, -stored.owner_allowance], (part) => part),
  };
  const shown = Object.values(screens);
  const differ = apart(Math.min(...shown), Math.max(...shown));
  return answer(`Office cost in ${month}`, differ ? [`the screens differ (${Object.entries(screens).map(([name, value]) => `${name} ${usd(value)}`).join(', ')})`] : [], `the screens agree on ${usd(screens.Margins)}`);
}

// Every expense booked in the month, summed straight from the bank-fed ledger, against the charges and the lines the Costs screen shows.
async function everyExpense(conn, now) {
  const { start, end } = monthRange(lastMonth(now), now);
  const [booked, costs] = [await conn('expenses as e').leftJoin('expense_categories as c', 'c.id', 'e.category_id').whereBetween('e.expense_date', [start, end])
    .groupBy('c.name').select('c.name').sum('e.amount as amount'), await costsScreen(conn, now)];
  const lines = [...costs.lines, ...costs.leftOut].filter((line) => !NOT_BOOKED_AS_EXPENSES.includes(line.key));
  const [money, charges, shown] = [total(booked, (row) => row.amount), total(lines.flatMap((line) => line.charges), (charge) => charge.amount), total(lines, (line) => line.amount)];
  const unplaced = booked.filter((row) => cents(row.amount) !== 0 && ![...OFFICE_CATEGORIES, ...NOT_OFFICE].includes(row.name));
  return answer(`Every expense in ${lastMonth(now)}`, [
    unplaced.length && `nobody has said whether these are office costs: ${some(unplaced.map((row) => `${row.name || 'no category'} ${usd(row.amount)}`))}`,
    apart(money, charges) && `${usd(money)} is booked, but the Costs screen lists ${usd(charges)}`,
    apart(money, shown) && `${usd(money)} is booked, but the Costs lines add up to ${usd(shown)}`,
  ].filter(Boolean), `all ${usd(money)} booked is on the Costs screen, in a named place`);
}

// The services against the job costs, and each month against the figures saved the morning before.
async function margins(conn, now) {
  const value = await getRealMargins(conn, { now });
  const moved = await movedMonths(conn, value);
  return answer('Margins, 3 months', [
    !value.reconciled && 'the services do not add up to the job costs',
    ...moved.map((row) => `${row.name} in ${row.month} went from ${Math.round(row.was)}% to ${Math.round(row.now)}% with the same visits`),
  ].filter(Boolean), 'the services add up to the job costs and no month moved');
}

const costOfVisit = `SELECT 1 FROM job_costs jc LEFT JOIN service_records sr ON sr.id = jc.service_record_id WHERE ss.id IN (jc.scheduled_service_id, sr.scheduled_service_id)`;

// The visits staff finished against the costs written for them, the products logged on them, and the prices those products have.
async function visitsCosted(conn, now) {
  const [value, yesterday] = [await getRealMargins(conn, { now }), etDateString(addETDays(now, -1))];
  const missing = await conn('scheduled_services as ss').where('ss.status', 'completed').whereBetween('ss.scheduled_date', [value.from, yesterday])
    .whereRaw(`NOT EXISTS (${costOfVisit})`).modify(whereNotInternalTestCustomer, 'ss.customer_id').orderBy('ss.scheduled_date', 'desc').select('ss.scheduled_date as date', 'ss.service_type');
  const bare = await finished(conn).whereBetween('jc.service_date', [etDateString(addETDays(now, -PRODUCT_CHECK_DAYS)), yesterday])
    .whereRaw('COALESCE(jc.products_cost, 0) = 0 AND jc.service_type !~* ?', [NO_PRODUCTS_EXPECTED.source]).orderBy('jc.service_date', 'desc').select('jc.service_date as date', 'jc.service_type');
  const stale = new Set([...value.services, ...value.free].flatMap((service) => service.productLines).filter((product) => product.stale).map((product) => product.name));
  const visits = (rows) => some(rows.map((row) => `${row.service_type} ${dateOnlyString(row.date)}`));
  return answer('Costs of finished visits', [
    missing.length && `${missing.length} finished with no costs, so Margins leaves them out: ${visits(missing)}`,
    bare.length && `${bare.length} in the last week with no products: ${visits(bare)}`,
    stale.size && `${stale.size} used products with an out-of-date price: ${some([...stale])}`,
  ].filter(Boolean), 'every visit has its costs and products, at prices that are up to date');
}

/** In the shape of number-checks.js' CHECKS. */
const COST_CHECKS = [
  ['number_office', 'Office cost on every screen', officeCost], ['number_expenses', 'Every expense has a place', everyExpense],
  ['number_margins', 'Margins', margins], ['number_costed', 'Costs of finished visits', visitsCosted],
];

module.exports = { COST_CHECKS };
