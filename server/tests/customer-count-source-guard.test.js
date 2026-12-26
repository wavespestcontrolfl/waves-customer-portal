/**
 * Source guard: a count of customers is never `active = true` on its own (owner 2026-12-26).
 * `customers.active` is true for every new lead, so counting on it told the owner 1,631 active customers when the Dashboard
 * showed 200 or so. A query that counts or adds up customers names who a customer is: whereLiveCustomer (customer-stages.js),
 * a plan or billing rule, or pipeline_stage. Reads the source only, no database.
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
// A join to customers counts something else: cards, payments, visits.
const FROM_CUSTOMERS = /(?<!join)\(\s*(?:\{ ?\w+: ?)?['"]customers(?: as \w+)?['"]/;
const RAW_ACTIVE = /['"](?:\w+\.)?active['"]\s*,\s*true|active:\s*true/;
const ADDS_UP = /\bcount\(|\bsum\(/i;
const NAMES_WHO = /whereLiveCustomer|whereRealCustomer|whereRecurringPlanCustomer|pipeline_stage|MONTHLY_LANE_SQL|MEMBERSHIP_TIER_SQL|customer_stage/;

/** The queries in `source` that count active customers without naming who a customer is, by line. */
function offenders(source) {
  const lines = source.split('\n').map((line) => line.replace(/^\s*\/\/.*$/, ''));
  return lines.flatMap((line, i) => {
    if (!FROM_CUSTOMERS.test(line)) return [];
    const query = lines.slice(i, i + 12).join('\n').split(';')[0];
    return RAW_ACTIVE.test(query) && ADDS_UP.test(query) && !NAMES_WHO.test(query) ? [i + 1] : [];
  });
}

function sources(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sources(full);
    return entry.name.endsWith('.js') ? [full] : [];
  });
}

test('it sees a raw count, on one line or several, and lets a named one pass', () => {
  expect(offenders("db('customers').where({ active: true }).count('* as n')")).toEqual([1]);
  expect(offenders("db('customers as c')\n  .where('c.active', true)\n  // who\n  .select(db.raw('SUM(monthly_rate) as mrr'))")).toEqual([1]);
  expect(offenders("db('customers').where({ active: true }).modify(whereRealCustomer).count('* as n')")).toEqual([]);
  expect(offenders("db('customers').where({ active: true }).select('id')")).toEqual([]);
  expect(offenders("db('payment_methods')\n  .join('customers', 'customers.id', 'customer_id')\n  .where('customers.active', true).count('* as n')")).toEqual([]);
});

test('no route or service counts active customers without naming who a customer is', () => {
  const found = ['routes', 'services'].flatMap((dir) => sources(path.join(ROOT, dir)))
    .flatMap((file) => offenders(fs.readFileSync(file, 'utf8')).map((line) => `server/${path.relative(ROOT, file)}:${line}`));
  expect(found).toEqual([]); // use .modify(whereLiveCustomer) from services/customer-stages.js
});
