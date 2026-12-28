/**
 * What to look at on the Margins screen: only findings with a dollar amount, each with its own visits, customers or bills. Read-only: it
 * texts, emails and reprices nobody. A visit is real-margins.js's figure at the buyer's rate, over the last 7 finished days. The paid
 * years and the bills with no tax are the weekly number checks' own (number-records.js).
 */
const { addETDays, etDateString } = require('../utils/datetime-et');
const { costOf } = require('./customer-margins');
const { billsForTax, overbooked, paidYears } = require('./number-records');
const { pricedVisits, serviceName } = require('./real-margins');

const DAYS = 7;
const WORTH_A_LOOK = 500; // $5: less is a rounding of an amount or a rate
const byDollars = (a, b) => b.cents - a.cents;
const sum = (list, valueOf) => list.reduce((total, item) => total + valueOf(item), 0);

/** Dollars of whole-lawn or listed products over the plan of the visit; none while a planned product has no price. */
function overPlan({ plan, listed }) {
  if (!plan || plan.missing.length) return 0;
  return sum(listed.filter(({ product_id: id }) => plan.ids.has(id)), ({ cents }) => cents) - plan.cents;
}

const VISIT_FINDINGS = [
  ['lost', 'Visits that cost more than they billed', (visit) => (visit.billed > 0 ? costOf(visit) - visit.billed : 0)],
  ['returns', 'Free return visits', (visit) => (visit.key === 'returns' ? costOf(visit) : 0)],
  ['products', 'Products over the plan', overPlan],
];

async function readFindings(db, now) {
  const [from, to] = [DAYS, 1].map((days) => etDateString(addETDays(now, -days)));
  const { visits } = await pricedVisits(db, from, to);
  const found = VISIT_FINDINGS.map(([key, name, centsOf]) => ({ key, name, rows: visits.map((visit) => ({ customerId: visit.customerId, day: visit.day, service: serviceName(visit.key), cents: centsOf(visit) })) }));
  const { terms } = await paidYears(db, now);
  found.push({ key: 'prepaid', name: 'Prepaid years booked too high', rows: terms.filter(overbooked).map((term) => ({ customerId: term.customer_id, day: term.start, cents: term.over })) });
  const { untaxed } = await billsForTax(db, now);
  found.push({ key: 'tax', name: 'Commercial bills with no sales tax', rows: untaxed.map((bill) => ({ customerId: bill.customer_id, invoiceId: bill.id, day: etDateString(bill.created_at), service: bill.service_type, cents: bill.due })) });
  const names = new Map((await db('customers').whereIn('id', found.flatMap(({ rows }) => rows.map((row) => row.customerId)).filter(Boolean)).select('id', 'first_name', 'last_name'))
    .map((row) => [row.id, [row.first_name, row.last_name].filter(Boolean).join(' ')]));
  const findings = found.map(({ rows, ...finding }) => {
    const own = rows.filter(({ cents }) => cents >= WORTH_A_LOOK).sort(byDollars);
    return { ...finding, dollars: sum(own, ({ cents }) => cents) / 100, rows: own.map(({ cents, ...row }) => ({ ...row, name: names.get(row.customerId) || 'No name', dollars: cents / 100 })) };
  });
  return { from, to, findings: findings.filter(({ rows }) => rows.length).sort((a, b) => b.dollars - a.dollars) };
}

/** One database state for every read, as on the services. */
function getMarginFindings(db, { now = new Date() } = {}) {
  return db.transaction((trx) => readFindings(trx, now), { isolationLevel: 'repeatable read', readOnly: true });
}

module.exports = { getMarginFindings };
