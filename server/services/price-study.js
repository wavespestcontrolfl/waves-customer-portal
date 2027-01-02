'use strict';

/**
 * Pricing > Margins > Price check: is each service priced too high, too low or about right? Read-only, fixed rules, no AI.
 *
 * Twelve months of decided estimates that asked for ONE service: a bundle's yes or no says nothing about one price in it.
 * Homes are compared with homes of their own size, because a bigger home costs more, and a one-time job with the same job.
 * In each size the estimates over the middle price are set against the rest, and a service adds up those comparisons, never
 * the raw counts: sizes that win differently would look like a price effect. A price costs sales when the dearer ones win clearly less.
 * What was never opened is left out: a price nobody saw lost nothing. Margins are the Margins screen's own (real-margins.js).
 */
const { addETDays, etDateString, parseETDateTime } = require('../utils/datetime-et');
const { SLICE_COLUMNS, resolvedRows, outcomeOf } = require('./estimate-winloss');
const { PRICED_DATA, currentData, oneServiceOf } = require('./estimate-one-service');
const { dimensionsFrom } = require('./estimate-pricing-audit');
const { INTERNAL_TEST_CUSTOMERS, whereNotInternalTestCustomer } = require('./internal-test-customers');
const { basisOf, pricedVisits } = require('./real-margins');
const { TARGET_PCT } = require('./customer-margins');
const { KINDS, lineOf, plain } = require('./margin-rows');
const { SERVICE_LINE_LABELS } = require('./estimate-service-lines');
const { mapInTurns } = require('../utils/yield-to-loop');

const DAYS = 365;
const ENOUGH = 10; // estimates on each side of the middle price, and visits behind a margin
const ENOUGH_FOR_A_MIDDLE = 4; // a size with fewer has no middle price to compare with
const MANY_OPENS = 5;
const CLEAR_GAP = 0.15; // the dearer half wins at least this much less often
const SMALL_GAP = 0.1; // or no more than this much less, which is no real difference
const CLEARLY_NOT_LUCK = 1.64; // standard errors: about 1 chance in 20
const WINS_EASILY = 0.6;

const PLANS = ['pest', 'lawn', 'mosquito', 'tree_shrub', 'termite', 'rodent', 'palm_injection'];
const HOME = { field: 'homeSqFt', steps: [1500, 2500] };
const SIZES = {
  lawn: { field: 'lawnSqFt', steps: [4000, 8000] },
  mosquito: { field: 'lotSqFt', steps: [10000, 20000] },
  tree_shrub: { field: 'bedArea', steps: [1000, 3000] },
  palm_injection: { field: 'palms', steps: [4, 10], unit: 'palms' },
};
const NO_SIZE = 'none';
const feet = (n) => n.toLocaleString('en-US');

/** The size group of a home, lawn, lot, planting bed or number of palms. */
function sizeOf(service, dimensions) {
  const { field, steps: [small, large] } = SIZES[service] || HOME;
  const area = Number(dimensions[field]) || 0;
  if (area <= 0) return NO_SIZE;
  if (area < small) return 'small';
  return area < large ? 'middle' : 'large';
}

function sizeName(service, size) {
  const { steps: [small, large], unit = 'sq ft' } = SIZES[service] || HOME;
  return {
    small: `Under ${feet(small)} ${unit}`, middle: `${feet(small)} to ${feet(large - 1)} ${unit}`, large: `${feet(large)} ${unit} and over`, [NO_SIZE]: 'Size not known',
  }[size];
}

const count = (list, test) => list.filter(test).length;
const cents = (n) => Math.round(n * 100) / 100;

function middle(prices) {
  const sorted = [...prices].sort((a, b) => a - b);
  const half = Math.floor(sorted.length / 2);
  return cents(sorted.length % 2 ? sorted[half] : (sorted[half - 1] + sorted[half]) / 2);
}

/** What the price was built on: the home, the lawn, the beds, or the palms. */
function measured(row) {
  const data = currentData(row);
  const result = data?.result;
  const injection = result?.results?.injection || result?.injection || (result?.lineItems || []).find((line) => line?.service === 'palm_injection');
  return { ...dimensionsFrom(data), palms: injection?.palms ?? injection?.palmCount };
}

const wasOpened = (row) => Number(row.view_count) > 0 || Boolean(row.viewed_at || row.last_viewed_at);

/** One decided estimate as the study reads it, or why it is not in it. */
function studied(row) {
  const { isWon, leavesRates } = outcomeOf(row);
  if (row.archived_at || leavesRates) return null;
  const { count: services, key: service, name, visits } = oneServiceOf(row);
  if (services > 1) return { out: 'bundles' };
  const monthly = Number(row.monthly_total) || 0;
  const price = monthly || Number(row.onetime_total) || 0;
  if (!service || price <= 0 || (monthly && !PLANS.includes(service)) || service.startsWith('commercial')) return { out: 'other' };
  return {
    id: row.id,
    service,
    name,
    per: monthly ? 'month' : 'once',
    price,
    size: sizeOf(service, measured(row)),
    visits,
    customerId: row.customer_id,
    won: isWon,
    opens: Number(row.view_count),
    // A customer who said no on the phone knew the price, opened or not.
    unseen: !isWon && !wasOpened(row) && row.status !== 'declined',
  };
}

/** Each size's two sides, weighed by how much it can say about price, and added up. A size with one side says nothing. */
function compare(sizes) {
  const both = sizes.filter(({ usual, dearer }) => usual.of && dearer.of).map(({ usual, dearer }) => {
    const share = (usual.won + dearer.won) / (usual.of + dearer.of);
    return { usual, dearer, weight: (usual.of * dearer.of) / (usual.of + dearer.of), spread: share * (1 - share) };
  });
  const all = both.reduce((sum, { weight }) => sum + weight, 0);
  const side = (name) => ({
    of: both.reduce((sum, size) => sum + size[name].of, 0),
    rate: all ? both.reduce((sum, { weight, [name]: { won, of } }) => sum + (weight * won) / of, 0) / all : null,
  });
  return { usual: side('usual'), dearer: side('dearer'), error: all ? Math.sqrt(both.reduce((sum, { weight, spread }) => sum + weight * spread, 0)) / all : 0 };
}

/** The answer: 'high', 'low', 'right', or 'unsure' when there is not enough to say. `sizes` are each size's two sides. */
function verdictOf({ sizes, marginPct = null }) {
  const { usual, dearer, error } = compare(sizes);
  if (Math.min(usual.of, dearer.of) < ENOUGH) return 'unsure';
  const gap = usual.rate - dearer.rate;
  if (gap >= CLEAR_GAP && gap >= CLEARLY_NOT_LUCK * error) return 'high';
  const winsEasily = (usual.rate + dearer.rate) / 2 >= WINS_EASILY;
  const thin = marginPct !== null && marginPct < TARGET_PCT;
  return gap < SMALL_GAP && (winsEasily || thin) ? 'low' : 'right';
}

/** The buyer margin of some visits, or null while too few, or too many without products or time, stand behind it. */
function marginOf(visits) {
  const unknown = Math.max(count(visits, (visit) => visit.noProducts), count(visits, (visit) => visit.noTime));
  if (visits.length < ENOUGH || unknown * 3 >= visits.length) return null;
  return basisOf(visits, 'buyer')?.marginPct ?? null;
}

const half = (list, dearer) => {
  const own = list.filter((one) => one.dearer === dearer);
  return { of: own.length, won: count(own, (one) => one.won) };
};

const sidesOf = (list) => ({ usual: half(list, false), dearer: half(list, true) });

/** One row's numbers: its estimates, split into the groups they are compared within. */
function figures(lists, marginPct) {
  const list = lists.flat();
  const seen = list.filter((one) => !one.unseen);
  const price = seen.length ? middle(seen.map((one) => one.price)) : null;
  const sizes = lists.map(sidesOf);
  const { usual, dearer } = compare(sizes);
  return {
    decided: seen.length,
    won: count(seen, (one) => one.won),
    neverOpened: list.length - seen.length,
    openedALot: count(seen, (one) => !one.won && one.opens >= MANY_OPENS),
    price,
    usual,
    dearer,
    marginPct,
    targetPrice: price === null || marginPct === null ? null : cents((price * (100 - marginPct)) / (100 - TARGET_PCT)),
    verdict: verdictOf({ sizes, marginPct }),
  };
}

/** Marks each estimate of one group as over its middle price or not. A group with too few has no middle, so it is on neither side. */
function markDearer(list) {
  const seen = list.filter((one) => !one.unseen);
  if (seen.length < ENOUGH_FOR_A_MIDDLE) return;
  const price = middle(seen.map((one) => one.price));
  for (const one of seen) one.dearer = one.price > price;
}

/** One size's estimates by visits a year: a monthly plan costs more than a quarterly one because it is more work. */
function byVisits(list) {
  const groups = new Map();
  for (const one of list) groups.set(one.visits, [...(groups.get(one.visits) || []), one]);
  return [...groups.values()];
}

function serviceRow(own, visits, name) {
  const [{ service, per }] = own;
  const sizes = ['small', 'middle', 'large', NO_SIZE].map((size) => ({ size, lists: byVisits(own.filter((one) => one.size === size)) })).filter(({ lists }) => lists.length);
  // Homes of a size we do not know can be of any size, so their prices are not compared.
  sizes.filter(({ size }) => size !== NO_SIZE).forEach(({ lists }) => lists.forEach(markDearer));
  return {
    key: rowKeyOf(own[0]),
    name,
    per,
    ...figures(sizes.flatMap(({ lists }) => lists), marginOf(visits)),
    sizes: sizes.map(({ size, lists }) => ({ key: size, name: sizeName(service, size), ...figures(lists, marginOf(visits.filter((visit) => visit.size === size))) })),
  };
}

/** The name of its Margins row. An old one-time estimate can have only the name of the service family, which alone would read as its plans. */
function marginsName({ service, name, per }) {
  if (per === 'month') return `Recurring ${KINDS[service].toLowerCase()}`;
  return name === SERVICE_LINE_LABELS[service] ? `One-time ${(KINDS[service] || name).toLowerCase()}` : lineOf(name).of.replace(/^Recurring /, 'One-time ');
}

/** One name for each row. Two jobs of one Margins row are two prices here, so each of them keeps its own, and still says it is one-time. */
function namesOf(rows) {
  const names = rows.map(([one]) => marginsName(one));
  return names.map((name, i) => {
    if (names.indexOf(name) === names.lastIndexOf(name)) return name;
    const own = plain(rows[i][0].name);
    return /^One-time /.test(name) && !/^One-time /.test(own) ? `${own}, one time` : own;
  });
}

/** A plan is one row per service. A one-time job is one row per job: an inspection and a treatment are not two prices of one thing. */
const rowKeyOf = ({ service, name, per }) => (per === 'month' ? `${service}:month` : `${name.toLowerCase()}:once`);

/** The size a visit was for: its own estimate's, or the customer's when all their estimates for that service agree. Two homes of two sizes do not. */
function sizeLookup(list) {
  const byEstimate = new Map(list.map((one) => [one.id, one.size]));
  const byCustomer = new Map();
  for (const one of list.filter(({ customerId }) => customerId)) {
    const customer = `${one.customerId}:${one.service}`;
    byCustomer.set(customer, byCustomer.has(customer) && byCustomer.get(customer) !== one.size ? NO_SIZE : one.size);
  }
  return (estimateId, customer) => byEstimate.get(estimateId) || byCustomer.get(customer);
}

/** Finished visits with what the study adds: whether they belong to a plan, the estimate they came from, and the size. */
async function sizedVisits(db, visits, sizeOfVisit) {
  // An included second visit has no price and no estimate of its own: it is a cost of the visit it follows.
  const booked = await db('scheduled_services as ss')
    .joinRaw('LEFT JOIN scheduled_services AS source ON ss.followup_included AND source.id = COALESCE(ss.followup_source_service_id, ss.parent_service_id)')
    .whereIn('ss.id', visits.map((visit) => visit.visitId).filter(Boolean))
    .select('ss.id', db.raw('COALESCE(ss.source_estimate_id, source.source_estimate_id) AS source_estimate_id'), db.raw('(COALESCE(ss.is_recurring, false) OR ss.recurring_parent_id IS NOT NULL OR COALESCE(source.is_recurring, false) OR source.recurring_parent_id IS NOT NULL) AS plan'));
  const byId = new Map(booked.map((visit) => [visit.id, visit]));
  return visits.map((visit) => {
    const { plan = false, source_estimate_id: estimateId = null } = byId.get(visit.visitId) || {};
    // The Margins screen keeps palms with trees and shrubs. Here they have a price of their own.
    const key = visit.key === 'tree_shrub' && /\bpalm\b/i.test(visit.serviceType) ? 'palm_injection' : visit.key;
    return { ...visit, key, plan, estimateId, size: sizeOfVisit(estimateId, `${visit.customerId}:${key}`) };
  });
}

/** The visits behind a row's price. A plan's are the service's plan visits. A one-time job's are only those its own estimates sold. */
function visitsBehind(own, visits) {
  const [{ service, per }] = own;
  if (per === 'month') return visits.filter((visit) => visit.plan && visit.key === service);
  const sizes = new Map(own.map((one) => [one.id, one.size]));
  return visits.filter((visit) => sizes.has(visit.estimateId)).map((visit) => ({ ...visit, size: sizes.get(visit.estimateId) }));
}

const COLUMNS = ['pricing_authority', ...SLICE_COLUMNS.filter((column) => column !== 'estimate_data')];
const realCustomers = (query) => query.whereNull('estimates.archived_at')
  .whereRaw(`NOT (LOWER(COALESCE(estimates.customer_name, '')) = ANY(?))`, [INTERNAL_TEST_CUSTOMERS])
  .modify(whereNotInternalTestCustomer, 'estimates.customer_id');

async function getPriceStudy(db, { now = new Date() } = {}) {
  const [from, to] = [etDateString(addETDays(now, -DAYS)), etDateString(now)];
  const [decided, { visits: finished }, competitors] = await Promise.all([
    resolvedRows(parseETDateTime(`${from}T00:00`).getTime(), { beforeMs: now.getTime(), narrow: realCustomers, columns: [...COLUMNS, db.raw(PRICED_DATA)] }),
    pricedVisits(db, from, to, { buyerOnly: true, supplies: true }),
    require('./competitor-prices').getCompetitorPrices(db, { from, now }),
  ]);
  const rows = (await mapInTurns(decided, studied)).filter(Boolean);
  const list = rows.filter((one) => !one.out);
  const visits = await sizedVisits(db, finished, sizeLookup(list));
  const rowsOf = new Map();
  for (const one of list) rowsOf.set(rowKeyOf(one), [...(rowsOf.get(rowKeyOf(one)) || []), one]);
  // A job done once or twice has nothing to compare, so it is counted and not listed. A plan always has its row.
  const [listed, rare] = [true, false].map((shown) => [...rowsOf.values()].filter((own) => (own[0].per === 'month' || own.length >= ENOUGH_FOR_A_MIDDLE) === shown));
  const names = namesOf(listed);
  const services = listed.map((own, i) => serviceRow(own, visitsBehind(own, visits), names[i]));
  return {
    from,
    to,
    targetPct: TARGET_PCT,
    services,
    rareJobs: rare.flat().length,
    bundles: count(rows, (one) => one.out === 'bundles'),
    competitors,
  };
}

module.exports = { getPriceStudy, verdictOf };
