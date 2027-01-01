'use strict';

/**
 * What the business costs and what each service makes, held against a second record (owner 2026-12-28). Part of number-checks.js:
 * the same shape, the same 5:30 AM email. Each reader is the screen's own code, never a copy of its query. A line names services,
 * dates and expense categories, never a customer. What staff typed stays in brackets: dashboard-reader.js drops those before a model reads it.
 */
const { addETDays, etDateString, etMonthStart } = require('../utils/datetime-et');
const { dateOnlyString } = require('../utils/date-only');
const { getRealMargins, finished, serviceKeyOf, visitsLeftOut, NO_PRODUCTS_EXPECTED, UNTREATED } = require('./real-margins');
const { COST_VISIT, revenueAsBilled } = require('./job-costing');
const { movedMonths } = require('./margin-days');
const { LISTED_SERVICES, pricedLawnProgram, unpricedUsage } = require('./planned-costs');
const { monthRange, getBookCosts } = require('./book-costs');
const { OFFICE_CATEGORIES } = require('./monthly-financial-snapshot');
const { leaveOutPayRunCategory } = require('./pay-run-books');
const featureGates = require('../config/feature-gates');
const { behind } = require('./number-rows');

// Every other expense category, left out of office cost on purpose. One in neither list is reported, so new money is never dropped unseen.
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
const apart = (a, b, near = NEAR_CENTS) => Math.abs(cents(a) - cents(b)) > near;
const some = (names) => `${names.slice(0, 3).join(', ')}${names.length > 3 ? ` and ${names.length - 3} more` : ''}`;
const answer = (name, wrong, fine, rows = []) => ({ off: wrong.length > 0, rows, line: `${name}: ${wrong.length ? wrong.join('; ') : fine}.` });
// The newest month the 5:35 AM job must have stored by now: it writes the month just closed on the 2nd, after this check.
const lastMonth = (now) => etMonthStart(addETDays(now, -2), -1).slice(0, 7);
const costsScreen = (conn, month, now) => getBookCosts(conn, monthRange(month, now), now);

// The month's office bills on the Margins screen, on the Costs screen (through the P&L), and in the month the 5:35 AM job stored.
async function officeCost(conn, now) {
  const { office } = await getRealMargins(conn, { now });
  if (!office || office.month < lastMonth(now)) return { off: true, line: `Office cost in ${lastMonth(now)}: the month was not saved.` };
  const { month } = office; // the newest one stored
  const [costs, stored] = [await costsScreen(conn, month, now), await conn('monthly_financial_snapshots').where({ month: `${month}-01` }).first()];
  const screens = {
    Margins: total([office.bills, office.onVisits], (part) => part),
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
  const ledger = conn('expenses').leftJoin('expense_categories', 'expense_categories.id', 'expenses.category_id').whereBetween('expenses.expense_date', [start, end])
    .groupBy('expense_categories.name').select('expense_categories.name').sum('expenses.amount as amount');
  // While pay runs are the wages, the bank payment of one is not an expense on any screen.
  const [booked, costs] = [await (featureGates.pnlPayRunWagesLive() ? leaveOutPayRunCategory(ledger) : ledger), await costsScreen(conn, lastMonth(now), now)];
  const lines = [...costs.lines, ...costs.leftOut].filter((line) => !NOT_BOOKED_AS_EXPENSES.includes(line.key));
  const [money, charges, shown] = [total(booked, (row) => row.amount), total(lines.flatMap((line) => line.charges), (charge) => charge.amount), total(lines, (line) => line.amount)];
  const unplaced = booked.filter((row) => cents(row.amount) !== 0 && ![...OFFICE_CATEGORIES, ...NOT_OFFICE].includes(row.name));
  return answer(`Every expense in ${lastMonth(now)}`, [
    unplaced.length && `${unplaced.length} in no named place, office cost or not (${some(unplaced.map((row) => `${row.name || 'no category'} ${usd(row.amount)}`))})`,
    apart(money, charges) && `${usd(money)} is booked, but the Costs screen lists ${usd(charges)}`,
    apart(money, shown) && `${usd(money)} is booked, but the Costs lines add up to ${usd(shown)}`,
  ].filter(Boolean), `all ${usd(money)} booked is on the Costs screen, in a named place`);
}

// The services against the job costs, and each month against the figures saved the morning before.
async function margins(conn, now) {
  const value = await getRealMargins(conn, { now });
  const { day, moved } = await movedMonths(conn, value, etDateString(now));
  return answer('Margins, 3 months', [
    !value.reconciled && 'the services do not add up to the job costs',
    day && day < etDateString(addETDays(now, -1)) && `no figures saved since ${day}`,
    ...moved.map((row) => `${row.name} in ${row.month} went from ${row.was} to ${row.now} with the same visits`),
  ].filter(Boolean), `the services add up to the job costs, and ${day ? `no month moved since ${day}` : 'no earlier day is saved to compare with yet'}`);
}

// The visits staff finished against the costs written for them, the products logged on them, and the prices those products have.
async function visitsCosted(conn, now) {
  const [value, yesterday] = [await getRealMargins(conn, { now }), etDateString(addETDays(now, -1))];
  const missing = await visitsLeftOut(conn, value.from, yesterday).orderBy('ss.scheduled_date', 'desc').select('ss.id', 'ss.scheduled_date as date', 'ss.service_type');
  const bare = await finished(conn).whereBetween('jc.service_date', [etDateString(addETDays(now, -PRODUCT_CHECK_DAYS)), yesterday])
    .whereRaw(`NOT ${UNTREATED}`).whereRaw('COALESCE(jc.products_cost, 0) = 0 AND COALESCE(jc.service_type, \'\') !~* ?', [NO_PRODUCTS_EXPECTED.source]).orderBy('jc.service_date', 'desc').select('jc.id', 'jc.service_date as date', 'jc.service_type');
  const products = [...value.services, ...value.free].flatMap((service) => service.productLines);
  const named = (fits) => [...new Set(products.filter(fits).map((product) => product.name))];
  const [stale, unpriced] = [named((product) => product.stale), named((product) => product.unpriced > 0 || product.price == null)];
  const program = await pricedLawnProgram(conn);
  const listed = (await unpricedUsage(conn)).filter((row) => LISTED_SERVICES.includes(serviceKeyOf({ service_type: row.service_type, revenue: 1 })));
  const unplanned = [...new Set([...[...(program?.steps.values() || [])].flatMap((step) => step.missing), ...listed.map((row) => row.product_name)])];
  const visits = (rows) => some(rows.map((row) => `${row.service_type || 'Visit'} ${dateOnlyString(row.date)}`));
  return answer('Costs of finished visits', [
    missing.length && `${missing.length} finished but not on Margins, with no costs or costs it cannot count (${visits(missing)})`,
    bare.length && `${bare.length} in the last week with no product cost (${visits(bare)})`,
    unpriced.length && `${unpriced.length} used products with no price, now or on some visits (${some(unpriced)})`,
    stale.length && `${stale.length} used products with an out-of-date price (${some(stale)})`,
    unplanned.length && `${unplanned.length} products on a service plan with no price, or a rate that cannot be priced (${some(unplanned)})`,
  ].filter(Boolean), 'every visit has its costs and products, at prices that are up to date', [
    ...behind('no_costs', 'scheduled_services', missing), ...behind('no_product_cost', 'job_costs', bare),
    ...[['no_price', unpriced], ['old_price', stale], ['plan_no_price', unplanned]].flatMap(([kind, names]) => behind(kind, 'products_catalog.name', names)),
  ]);
}

// The money each visit of these cost rows (costRows in job-costing.js) counts against what job costing would count from its paid year or its live bill
// (revenueAsBilled), so a visit counted again is off this list. A bill or a year taken back since is found too. A visit with neither is on the Billing recovery list (number-checks.js
// doneNotBilled). The nightly re-cost counts again each one that is off by a cent (near 0). A visit with two cost rows is right when one is:
// costing writes one of them.
async function visitsAgainstBills(conn, rows, near = NEAR_CENTS) {
  const visits = await rows.whereRaw(`${COST_VISIT} IS NOT NULL`)
    .orderBy('jc.service_date', 'desc').select(conn.raw(`${COST_VISIT} AS id`), 'jc.service_record_id', 'jc.service_date as date', 'jc.service_type', 'jc.revenue');
  const byId = async (table, ids) => new Map((await conn(table).whereIn('id', ids.filter(Boolean))).map((row) => [row.id, row]));
  const [booked, records] = [await byId('scheduled_services', visits.map((visit) => visit.id)), await byId('service_records', visits.map((visit) => visit.service_record_id))];
  const customers = await byId('customers', [...booked.values()].map((svc) => svc.customer_id));
  const wrong = new Map();
  const right = new Set();
  for (const visit of visits) {
    const svc = booked.get(visit.id);
    if (!svc) continue; // the visit is deleted
    const counted = await revenueAsBilled(conn, svc, records.get(visit.service_record_id), { stored: visit.revenue, customer: customers.get(svc.customer_id) });
    if (counted && apart(counted.billed, visit.revenue, near)) wrong.set(visit.id, { ...visit, ...counted });
    else right.add(visit.id);
  }
  return { visits, wrong: [...wrong.values()].filter((visit) => !right.has(visit.id)) };
}

async function visitsBilled(conn, now) {
  const { visits, wrong } = await visitsAgainstBills(conn, finished(conn).whereBetween('jc.service_date', [etMonthStart(now, -2), etDateString(addETDays(now, -1))]));
  const named = some(wrong.map((visit) => `${visit.service_type} ${dateOnlyString(visit.date)} counted ${usd(visit.revenue)} and ${visit.withdrawn ? 'its bill no longer stands' : `was billed ${usd(visit.billed)}`}`));
  return answer('Visits against their bills, 3 months', wrong.length ? [`${wrong.length} of ${visits.length} count another amount than their bill (${named})`] : [], 'no visit counts another amount than its bill', behind('not_its_bill', 'scheduled_services', wrong));
}

/** In the shape of number-checks.js' CHECKS. */
const COST_CHECKS = [
  ['number_office', 'Office cost on every screen', officeCost], ['number_expenses', 'Every expense has a place', everyExpense],
  ['number_margins', 'Margins', margins], ['number_costed', 'Costs of finished visits', visitsCosted],
  ['number_visit_bills', 'Visits against their bills', visitsBilled],
];

module.exports = { COST_CHECKS, visitsAgainstBills };
