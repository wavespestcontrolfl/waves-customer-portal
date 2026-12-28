/**
 * What each customer makes in a calendar year, all services together (Pricing > Margins > Customers). Read-only.
 *
 * A finished visit is real-margins.js's own figure on the buyer's basis. A visit still on the calendar is planned:
 *   billed     job costing's own revenue rule (deriveRevenueFromOwnSources): a prepaid visit's share, else its price, after discounts
 *   labor      the owner's standard minutes for the home, else the booked length, at the all-in labor rate
 *   drive      10 minutes, once for a customer's visits of one day
 *   products   the lawn program's step or the stored list (planned-costs.js), else what that service's visits averaged over 12 months
 *
 * Only visits on the calendar count, so a plan that is not booked to December yet shows the part that is.
 * The target is the owner's (2026-10-09): labor at the buyer's rate against a 45% margin. Office bills are not in it, as on the services.
 */
const { addETDays, etDateString } = require('../utils/datetime-et');
const { dateOnlyString } = require('../utils/date-only');
const { whereNotInternalTestCustomer } = require('./internal-test-customers');
const jobCosting = require('./job-costing');
const { attachPropertySizing } = require('./property-sizing-sync');
const { LISTED_SERVICES, PLANNED_DRIVE_MINUTES, productsAhead } = require('./planned-costs');
const { pricedVisits, serviceKeyOf, serviceName } = require('./real-margins');

const TARGET_PCT = 45;
const AHEAD = ['pending', 'confirmed', 'rescheduled', 'en_route', 'on_site'];

const num = (value) => Number(value) || 0;
const toCents = (dollars) => Math.round(num(dollars) * 100);
const sum = (list, valueOf) => list.reduce((total, item) => total + valueOf(item), 0);
const groupBy = (list, keyOf) => {
  const groups = new Map();
  for (const item of list) groups.set(keyOf(item), [...(groups.get(keyOf(item)) || []), item]);
  return groups;
};

/** What a booked visit will bill, in cents. Its price answers for most; a prepaid or unpriced one is looked up. */
async function billedAhead(db, visit) {
  const lookUp = visit.annual_prepay_term_id || !(num(visit.estimated_price) > 0);
  const customer = { monthly_rate: visit.monthly_rate };
  const ownRevenue = lookUp ? await jobCosting.loadOwnRevenueSources(db, visit, null, { customer }) : { prepayShare: 0 };
  return toCents(jobCosting.deriveRevenueFromOwnSources({ scheduledService: visit, customer, ownRevenue }));
}

/** What a finished visit's products cost on average, by service, for one that has no plan. */
function averageProducts(visits) {
  return new Map([...groupBy(visits, (visit) => visit.key)].map(([key, own]) => [key, Math.round(sum(own, (visit) => visit.products) / own.length)]));
}

async function visitsAhead(db, { from, to, buyerRate, averages }) {
  const rows = await db('scheduled_services as ss').join('customers as c', 'c.id', 'ss.customer_id').whereIn('ss.status', AHEAD)
    .whereBetween('ss.scheduled_date', [from, to]).modify(whereNotInternalTestCustomer, 'ss.customer_id').orderBy(['ss.scheduled_date', 'ss.id']).select('ss.*', 'c.monthly_rate');
  await attachPropertySizing(db, rows);
  const visits = [];
  for (const row of rows) {
    const billed = await billedAhead(db, row);
    visits.push({ row, billed, key: serviceKeyOf({ ...row, revenue: billed / 100 }) });
  }
  const idsOf = (keep) => visits.filter(({ key }) => keep(key)).map(({ row }) => row.id);
  const planned = await productsAhead(db, { lawn: idsOf((key) => key === 'lawn'), listed: idsOf((key) => LISTED_SERVICES.includes(key)) });
  const trips = new Set();
  return visits.map(({ row, billed, key }) => {
    const trip = `${row.customer_id} ${dateOnlyString(row.scheduled_date)}`;
    const minutes = (jobCosting.standardLaborMinutesFor(row) ?? num(row.estimated_duration_minutes)) + (trips.has(trip) ? 0 : PLANNED_DRIVE_MINUTES);
    trips.add(trip);
    return { customerId: row.customer_id, visitId: row.id, key, billed, cost: Math.round((minutes / 60) * buyerRate * 100) + (planned.get(row.id) ?? averages.get(key) ?? 0), ahead: true };
  });
}

const costOf = ({ buyer, products, other }) => buyer.labor + buyer.drive + products + other;

/** Dollars taken off these visits, from the discounts saved on them. */
async function discountsByVisit(db, visitIds) {
  const rows = await db('scheduled_services').whereIn('id', visitIds).select('id', db.raw('COALESCE(discount_dollars, 0) + COALESCE(line_discount_dollars, 0) AS off'));
  return new Map(rows.map((row) => [row.id, toCents(row.off)]));
}

function figures(visits) {
  const [billed, cost, discounts] = ['billed', 'cost', 'off'].map((part) => sum(visits, (visit) => visit[part]));
  const kept = billed - cost;
  return {
    visits: visits.length,
    ahead: visits.filter((visit) => visit.ahead).length,
    billed: billed / 100,
    cost: cost / 100,
    kept: kept / 100,
    discounts: discounts / 100,
    marginPct: billed > 0 ? Math.round((kept / billed) * 1000) / 10 : null,
    // What it would have to bill more, at the same costs, to reach the target.
    short: Math.max(0, Math.ceil(cost / (1 - TARGET_PCT / 100)) - billed) / 100,
  };
}

async function readCustomerMargins(db, year, now) {
  const today = etDateString(now);
  const [first, last] = [`${year}-01-01`, `${year}-12-31`];
  const { buyerRate, visits: costed } = await pricedVisits(db, [first, etDateString(addETDays(now, -365))].sort()[0], today);
  const finished = costed.filter((visit) => visit.month.startsWith(String(year))).map((visit) => ({ ...visit, cost: costOf(visit), ahead: false }));
  const booked = await visitsAhead(db, { from: [first, today].sort()[1], to: last, buyerRate, averages: averageProducts(costed) });
  const all = [...finished, ...booked];
  const off = await discountsByVisit(db, all.map((visit) => visit.visitId).filter(Boolean));
  const byCustomer = groupBy(all.map((visit) => ({ ...visit, off: off.get(visit.visitId) || 0 })), (visit) => visit.customerId);
  const names = new Map((await db('customers').whereIn('id', [...byCustomer.keys()].filter(Boolean)).select('id', 'first_name', 'last_name')).map((row) => [row.id, [row.first_name, row.last_name].filter(Boolean).join(' ')]));
  const rows = [...byCustomer].map(([id, visits]) => ({
    id,
    name: names.get(id) || 'No name',
    ...figures(visits),
    services: [...groupBy(visits, (visit) => visit.key)].map(([key, own]) => ({ key, name: serviceName(key), ...figures(own) })).sort((a, b) => b.billed - a.billed),
  }));
  const paying = rows.filter((row) => row.billed > 0);
  return {
    year,
    targetPct: TARGET_PCT,
    total: figures([...byCustomer.values()].flat()),
    customers: paying.length,
    under: paying.filter((row) => row.marginPct < TARGET_PCT).sort((a, b) => b.short - a.short),
    unbilled: { customers: rows.length - paying.length, cost: sum(rows.filter((row) => !(row.billed > 0)), (row) => row.cost) },
  };
}

/** One database state for every read, as on the services. */
function getCustomerMargins(db, { year, now = new Date() }) {
  return db.transaction((trx) => readCustomerMargins(trx, year, now), { isolationLevel: 'repeatable read', readOnly: true });
}

module.exports = { TARGET_PCT, getCustomerMargins };
