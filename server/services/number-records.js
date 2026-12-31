'use strict';

/**
 * Four records that lose money or proof quietly, looked at once a week (owner's brief 2026-12-28). Part of number-checks.js: the same shape and
 * the same 5:30 AM email, on Mondays. The other days read yesterday alone for two of them, so a record is named while the visit is still
 * remembered and never again the next day (2026-12-30). Read-only. Names stay in brackets: dashboard-reader.js drops those before a model reads a line.
 * Label limits are not here: every finished visit is judged as it closes (completion-label-audit.js).
 */
const { addETDays, etDateString } = require('../utils/datetime-et');
const { dateOnlyString } = require('../utils/date-only');
const { whereNotInternalTestCustomer } = require('./internal-test-customers');
const { coveredTermsAsOf, normalizeCoverageServiceType, serviceMatchesCoverage } = require('./annual-prepay-renewals');
const { finished, serviceKeyOf } = require('./real-margins');
const TaxCalculator = require('./tax-calculator');
const { behind } = require('./number-rows');

const DAYS = 90;
const WEEK = 7;
const YESTERDAY = 1;
const PLACED = ['bait_placement', 'station_check', 'station_placement']; // counted by the piece: a bait or a station has no rate
const DEAD_BILL = ['draft', 'void', 'cancelled', 'canceled'];
const LIVE_VISIT = ['pending', 'confirmed', 'rescheduled', 'en_route', 'on_site'];

const cents = (dollars) => Math.round(Number(dollars || 0) * 100);
const many = (n, noun) => `${n} ${noun}${n === 1 ? '' : 's'}`;
const usd = (inCents) => `$${Math.round(inCents / 100).toLocaleString('en-US')}`;
const sum = (list, valueOf) => list.reduce((total, item) => total + valueOf(item), 0);
const since = (now, days) => etDateString(addETDays(now, -days));
const nameOf = (conn) => conn.raw("TRIM(CONCAT(c.first_name, ' ', c.last_name)) AS name");
const span = (days) => (days === YESTERDAY ? 'yesterday' : `${days} days`);
const some = (rows) => {
  const names = [...new Set(rows.map((row) => row.name))];
  return ` (${names.slice(0, 3).join(', ')}${names.length > 3 ? ` and ${names.length - 3} more` : ''})`;
};
const answer = (name, wrong, fine, rows = []) => ({ off: wrong.length > 0, rows, line: `${name}: ${wrong.length ? wrong.join('; ') : fine}.` });

// Finished visits booked at $0, against the reasons a visit can be free: a return, a look, a follow-up sold with the job, a paid year,
// or staff closing it as free in Billing Recovery.
async function freeVisits(conn, now) {
  const rows = await finished(conn).join('customers as c', 'c.id', 'jc.customer_id').whereBetween('jc.service_date', [since(now, DAYS), since(now, 1)])
    .whereRaw('COALESCE(jc.revenue, 0) = 0 AND ss.annual_prepay_term_id IS NULL AND COALESCE(ss.followup_included, false) = false')
    .whereNotExists(conn('visit_billing_dispositions as v').whereRaw("v.scheduled_service_id = ss.id AND v.disposition = 'intentionally_free'"))
    .select('ss.id', nameOf(conn), 'jc.revenue', 'jc.service_type', 'ss.estimated_price', 'ss.followup_included', 'ss.service_key_snapshot', 'ss.service_category_snapshot',
      conn.raw('(COALESCE(ss.is_callback, false) OR COALESCE(sr.is_callback, false)) AS is_callback'));
  const paid = rows.filter((row) => !['returns', 'assessments'].includes(serviceKeyOf(row)));
  const [priced, free] = [paid.filter((row) => cents(row.estimated_price) > 0), paid.filter((row) => !(cents(row.estimated_price) > 0))];
  return answer(`Visits at $0, ${DAYS} days`, [
    priced.length && `${priced.length} with a price on the visit but $0 in the job costs${some(priced)}`,
    free.length && `${free.length} with no price and no reason${some(free)}`,
  ].filter(Boolean), 'each one has a reason', [...behind('priced', 'scheduled_services', priced), ...behind('no_reason', 'scheduled_services', free)]);
}

// Products logged on finished visits, against the rate: one typed, or an amount over an area. By the day it was saved, so
// one closed out late is looked at then, and yesterday's are named once; the week reads the day of the visit too.
async function treatmentRates(conn, now, days = WEEK) {
  const range = [since(now, days), since(now, 1)];
  const rows = await conn('property_application_history as p').leftJoin('products_catalog as c', 'c.id', 'p.product_id').whereNull('p.retracted_at')
    .where((q) => {
      q.whereRaw("(p.created_at AT TIME ZONE 'America/New_York')::date BETWEEN ? AND ?", range);
      if (days !== YESTERDAY) q.orWhereBetween('p.application_date', range);
    })
    .whereRaw("COALESCE(p.application_method, '') <> ALL(?)", [PLACED]).modify(whereNotInternalTestCustomer, 'p.customer_id')
    .select('p.id', conn.raw("COALESCE(c.name, NULLIF(p.product_name_snapshot, ''), 'no product name') AS name"), conn.raw('(COALESCE(p.application_rate, 0) > 0 OR (COALESCE(p.quantity_applied, 0) > 0 AND COALESCE(p.area_treated_sqft, 0) > 0)) AS rated')).orderBy('name');
  const none = rows.filter((row) => !row.rated);
  return answer(`Treatment records, ${span(days)}`, none.length ? [`${none.length} of ${rows.length} products logged with no rate${some(none)}`] : [], `all ${rows.length} products have a rate`, behind('no_rate', 'property_application_history', none));
}

/** The visits of one paid year: the plan's own service, inside its dates, linked to it or not (the first one often is not). */
const differ = (one, other) => Boolean(one && other && one !== other);
// Never a visit that names another paid year, estimate or home, as the renewal module reads one (stampedRowInNonSuccessorScope).
const ownVisit = (term, visit) => visit.customer_id === term.customer_id && serviceMatchesCoverage(visit, normalizeCoverageServiceType(term.coverage_service_type))
  && !differ(visit.annual_prepay_term_id, term.id) && !differ(visit.source_estimate_id, term.source_estimate_id) && !differ(visit.property_id, term.property_id);
const visitsOf = (term, visits) => visits.filter((visit) => ownVisit(term, visit) && visit.day >= term.start && visit.day <= term.end);

function judgeTerm(term, visits) {
  const own = visitsOf(term, visits);
  const done = own.filter((visit) => visit.status === 'completed');
  // One that belongs to the year and is booked after its last day is still one they get.
  const late = visits.filter((visit) => visit.annual_prepay_term_id === term.id && visit.status !== 'completed' && visit.day > term.end);
  const share = Math.round((cents(term.prepay_amount) / term.sold) * done.length);
  return { ...term, done: done.length, planned: own.length + late.length, over: sum(done, (visit) => cents(visit.revenue)) - share };
}

/** Every paid year of the last 12 months beside its own visits; `over` is what the job costs book above their share, in cents. */
async function paidYears(conn, now) {
  const terms = (await coveredTermsAsOf(conn, null).join('customers as c', 'c.id', 't.customer_id').where('t.coverage_visit_count', '>', 0).where('t.prepay_amount', '>', 0)
    .where('t.term_end', '>=', since(now, 365)).modify(whereNotInternalTestCustomer, 't.customer_id')
    .select('t.id', 't.source_estimate_id', 't.customer_id', 't.term_start', 't.term_end', 't.prepay_amount', 't.coverage_visit_count', 't.coverage_service_type', nameOf(conn)))
    .map((row) => ({ ...row, sold: Number(row.coverage_visit_count), start: dateOnlyString(row.term_start), end: dateOnlyString(row.term_end) }));
  const visits = (await conn('scheduled_services as s').leftJoin('job_costs as jc', 'jc.scheduled_service_id', 's.id').join('customers as c', 'c.id', 's.customer_id')
    .whereIn('s.customer_id', terms.map((term) => term.customer_id)).whereIn('s.status', ['completed', ...LIVE_VISIT])
    .whereRaw('COALESCE(s.is_callback, false) = false AND COALESCE(s.followup_included, false) = false')
    .select('s.id', 's.annual_prepay_term_id', 's.source_estimate_id', 's.property_id', 's.customer_id', 's.status', 's.scheduled_date', 's.service_type', 'jc.revenue', nameOf(conn),
      conn.raw('EXISTS (SELECT 1 FROM invoices i WHERE i.scheduled_service_id = s.id AND i.status <> ALL(?)) AS billed', [DEAD_BILL])))
    .map((row) => ({ ...row, day: dateOnlyString(row.scheduled_date) }));
  for (const term of terms) term.property_id = visits.find((visit) => visit.annual_prepay_term_id === term.id && visit.property_id)?.property_id;
  return { visits, terms: terms.map((term) => judgeTerm(term, visits)) };
}

const overbooked = ({ over }) => over >= 100; // a dollar or more, never the cents of an uneven split

// Paid years, against their visits: how many were sold, what the job costs book for them, and visits after the year ended.
async function prepaidPlans(conn, now) {
  const { visits, terms: judged } = await paidYears(conn, now);
  const short = judged.filter((term) => term.planned < term.sold);
  const more = judged.filter((term) => term.done > term.sold);
  const twice = judged.filter(overbooked);
  const covered = new Set(judged.flatMap((term) => visitsOf(term, visits)));
  const after = visits.filter((visit) => visit.status === 'completed' && !visit.billed && !covered.has(visit) && judged.some((term) => term.end < visit.day && ownVisit({ ...term, id: null }, visit)));
  return answer('Prepaid plans', [
    short.length && `${short.length} with fewer visits done and booked than were sold${some(short)}`,
    more.length && `${more.length} with more visits done than were sold${some(more)}`,
    twice.length && `${twice.length} with ${usd(sum(twice, (term) => term.over))} more in the job costs than their visits' share of the year${some(twice)}`,
    after.length && `${many(after.length, 'visit')} after the paid year ended, with no bill${some(after)}`,
  ].filter(Boolean), `all ${judged.length} match the visits sold and paid`, [
    ...[['short', short], ['more', more], ['booked_twice', twice]].flatMap(([kind, terms]) => behind(kind, 'annual_prepay_terms', terms)), ...behind('after_the_year', 'scheduled_services', after),
  ]);
}

/** Bills of the last `days`, and the ones with no sales tax for a commercial property: the portal's own tax rule, told that it is one. `due` in cents. */
async function billsForTax(conn, now, days = DAYS) {
  const bills = await conn('invoices as i').join('customers as c', 'c.id', 'i.customer_id').leftJoin('scheduled_services as s', 's.id', 'i.scheduled_service_id')
    .leftJoin('customer_properties as p', 'p.id', 's.property_id').whereNotIn('i.status', DEAD_BILL).where('i.total', '>', 0).whereNull('i.payer_id')
    .whereRaw("(i.created_at AT TIME ZONE 'America/New_York')::date BETWEEN ? AND ?", [since(now, days), since(now, 1)]).modify(whereNotInternalTestCustomer, 'i.customer_id')
    .select('i.id', 'i.created_at', 'i.customer_id', 'i.total', 'i.tax_amount', 'i.scheduled_service_id', conn.raw("COALESCE(NULLIF(s.service_type, ''), NULLIF(i.service_type, ''), NULLIF(i.title, '')) AS service_type"), nameOf(conn), conn.raw("COALESCE(NULLIF(p.property_type, ''), NULLIF(c.property_type, '')) AS kind"));
  const untaxed = [];
  for (const bill of bills.filter((row) => ['commercial', 'business'].includes(row.kind) && cents(row.tax_amount) === 0)) {
    const due = await TaxCalculator.calculateTax(bill.customer_id, bill.service_type, Number(bill.total), { database: conn, isCommercial: true, scheduledServiceId: bill.scheduled_service_id });
    if (cents(due.amount) > 0) untaxed.push({ ...bill, due: cents(due.amount) });
  }
  return { bills, untaxed };
}

async function salesTax(conn, now, days = DAYS) {
  const { bills, untaxed } = await billsForTax(conn, now, days);
  const unknown = bills.filter((row) => !row.kind);
  return answer(`Sales tax, ${span(days)}`, [
    untaxed.length && `${many(untaxed.length, 'bill')} for a commercial property with no tax, about ${usd(sum(untaxed, (bill) => bill.due))}${some(untaxed)}`,
    unknown.length && `${unknown.length} of ${bills.length} bills with no property type on file, so tax cannot be judged${some(unknown)}`,
  ].filter(Boolean), `all ${bills.length} bills have a property type, and the commercial ones their tax`, [...behind('no_tax', 'invoices', untaxed), ...behind('no_property_type', 'invoices', unknown)]);
}

/** In the shape of number-checks.js' CHECKS. */
const WEEKLY_CHECKS = [
  ['number_free', 'Visits at $0', freeVisits], ['number_rates', 'Treatment records', treatmentRates],
  ['number_prepaid', 'Prepaid plans', prepaidPlans], ['number_tax', 'Sales tax', salesTax],
];

/** Every day but Monday: yesterday's records, under the weekly keys. */
const DAILY_CHECKS = [
  ['number_rates', 'Treatment records', (conn, now) => treatmentRates(conn, now, YESTERDAY)],
  ['number_tax', 'Sales tax', (conn, now) => salesTax(conn, now, YESTERDAY)],
];

module.exports = { DAILY_CHECKS, WEEKLY_CHECKS, billsForTax, overbooked, paidYears };
