'use strict';

/**
 * Pricing > Margins > Price check: is each service priced too high, too low or about right? Read-only, fixed rules, no AI.
 *
 * Twelve months of decided estimates that asked for ONE service: a bundle's yes or no says nothing about one price in it.
 * Homes are compared with homes of their own size, because a bigger home costs more. In each size the estimates over the
 * middle price are set against the rest. A price costs sales when the dearer ones win clearly less.
 * What was never opened is left out: a price nobody saw lost nothing. Margins are the Margins screen's own (real-margins.js).
 */
const { addETDays, etDateString, parseETDateTime } = require('../utils/datetime-et');
const { resolvedRows, outcomeOf } = require('./estimate-winloss');
const { SERVICE_LINE_LABELS, inferEstimateServiceLines, parseEstimateData } = require('./estimate-service-lines');
const { dimensionsFrom } = require('./estimate-pricing-audit');
const { INTERNAL_TEST_CUSTOMERS, whereNotInternalTestCustomer } = require('./internal-test-customers');
const { basisOf, pricedVisits } = require('./real-margins');
const { TARGET_PCT } = require('./customer-margins');

const DAYS = 365;
const ENOUGH = 10; // estimates on each side of the middle price, and visits behind a margin
const ENOUGH_FOR_A_MIDDLE = 4; // a size with fewer has no middle price to compare with
const MANY_OPENS = 5;
const CLEAR_GAP = 0.15; // the dearer half wins at least this much less often
const SMALL_GAP = 0.1; // or no more than this much less, which is no real difference
const CLEARLY_NOT_LUCK = 1.64; // standard errors: about 1 chance in 20
const WINS_EASILY = 0.6;

const SERVICES = ['pest', 'lawn', 'mosquito', 'tree_shrub', 'termite', 'rodent'];
const HOME = { field: 'homeSqFt', steps: [1500, 2500] };
const SIZES = {
  lawn: { field: 'lawnSqFt', steps: [4000, 8000] },
  tree_shrub: { field: 'bedArea', steps: [1000, 3000] },
};
const NO_SIZE = 'none';
const feet = (n) => n.toLocaleString('en-US');

/** The size group of a home, lawn or planting bed. */
function sizeOf(service, dimensions) {
  const { field, steps: [small, large] } = SIZES[service] || HOME;
  const area = Number(dimensions[field]) || 0;
  if (area <= 0) return NO_SIZE;
  if (area < small) return 'small';
  return area < large ? 'middle' : 'large';
}

function sizeName(service, size) {
  const { steps: [small, large] } = SIZES[service] || HOME;
  return {
    small: `Under ${feet(small)} sq ft`, middle: `${feet(small)} to ${feet(large - 1)} sq ft`, large: `${feet(large)} sq ft and over`, [NO_SIZE]: 'Size not known',
  }[size];
}

const count = (list, test) => list.filter(test).length;
const cents = (n) => Math.round(n * 100) / 100;

function middle(prices) {
  const sorted = [...prices].sort((a, b) => a - b);
  const half = Math.floor(sorted.length / 2);
  return cents(sorted.length % 2 ? sorted[half] : (sorted[half - 1] + sorted[half]) / 2);
}

const wasOpened = (row) => Number(row.view_count) > 0 || Boolean(row.viewed_at || row.last_viewed_at);

/** One decided estimate as the study reads it, or why it is not in it. */
function studied(row) {
  const { isWon, leavesRates } = outcomeOf(row);
  if (row.archived_at || leavesRates) return null;
  const estimateData = parseEstimateData(row.estimate_data);
  const keys = new Set(inferEstimateServiceLines({ ...row, estimateData, serviceInterest: row.service_interest }).map((line) => line.key));
  if (keys.size > 1) return { out: 'bundles' };
  const [service] = keys;
  const monthly = Number(row.monthly_total) || 0;
  const price = monthly || Number(row.onetime_total) || 0;
  if (!SERVICES.includes(service) || price <= 0) return { out: 'other' };
  return {
    service,
    per: monthly ? 'month' : 'once',
    price,
    size: sizeOf(service, dimensionsFrom(estimateData)),
    customerId: row.customer_id,
    won: isWon,
    opens: Number(row.view_count) || 0,
    // A customer who said no on the phone knew the price, opened or not.
    unseen: !isWon && !wasOpened(row) && row.status !== 'declined',
  };
}

const rate = ({ won, of }) => (of ? won / of : 0);

/** Whether the dearer half wins less often by more than luck: two shares, pooled standard error. */
function clearlyLess(usual, dearer) {
  const all = (usual.won + dearer.won) / (usual.of + dearer.of);
  const error = Math.sqrt(all * (1 - all) * (1 / usual.of + 1 / dearer.of));
  return error > 0 && (rate(usual) - rate(dearer)) / error >= CLEARLY_NOT_LUCK;
}

/** The answer: 'high', 'low', 'right', or 'unsure' when there is not enough to say. */
function verdictOf({ usual, dearer, marginPct }) {
  if (Math.min(usual.of, dearer.of) < ENOUGH) return 'unsure';
  const gap = rate(usual) - rate(dearer);
  if (gap >= CLEAR_GAP && clearlyLess(usual, dearer)) return 'high';
  const winsEasily = rate({ won: usual.won + dearer.won, of: usual.of + dearer.of }) >= WINS_EASILY;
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

function figures(list, marginPct) {
  const seen = list.filter((one) => !one.unseen);
  const price = seen.length ? middle(seen.map((one) => one.price)) : null;
  const [usual, dearer] = [half(seen, false), half(seen, true)];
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
    verdict: verdictOf({ usual, dearer, marginPct }),
  };
}

/** Marks each estimate of one size as over its middle price or not. A size with too few has no middle, so it is on neither side. */
function markDearer(list) {
  const seen = list.filter((one) => !one.unseen);
  if (seen.length < ENOUGH_FOR_A_MIDDLE) return;
  const price = middle(seen.map((one) => one.price));
  for (const one of seen) one.dearer = one.price > price;
}

function serviceRow(service, per, own, visits) {
  const sizes = ['small', 'middle', 'large', NO_SIZE].map((size) => ({ size, list: own.filter((one) => one.size === size) })).filter(({ list }) => list.length);
  sizes.forEach(({ list }) => markDearer(list));
  const all = marginOf(visits);
  return {
    key: `${service}:${per}`,
    name: SERVICE_LINE_LABELS[service],
    per,
    ...figures(own, all),
    sizes: sizes.map(({ size, list }) => ({ key: size, name: sizeName(service, size), ...figures(list, marginOf(visits.filter((visit) => visit.size === size))) })),
  };
}

/** Finished visits with the two things the study adds: whether they belong to a plan, and the size of the home. */
async function sizedVisits(db, from, to, sizeByCustomer) {
  const { visits } = await pricedVisits(db, from, to);
  const ids = visits.map((visit) => visit.visitId).filter(Boolean);
  const plans = new Set((await db('scheduled_services').whereIn('id', ids).where((q) => q.where('is_recurring', true).orWhereNotNull('recurring_parent_id')).select('id')).map(({ id }) => id));
  return visits.map((visit) => ({ ...visit, per: plans.has(visit.visitId) ? 'month' : 'once', size: sizeByCustomer.get(`${visit.customerId}:${visit.key}`) }));
}

const realCustomers = (query) => query
  .whereRaw(`NOT (LOWER(COALESCE(estimates.customer_name, '')) = ANY(?))`, [INTERNAL_TEST_CUSTOMERS])
  .modify(whereNotInternalTestCustomer, 'estimates.customer_id');

async function getPriceStudy(db, { now = new Date() } = {}) {
  const [from, to] = [etDateString(addETDays(now, -DAYS)), etDateString(now)];
  const rows = (await resolvedRows(parseETDateTime(`${from}T00:00`).getTime(), { beforeMs: now.getTime(), narrow: realCustomers })).map(studied).filter(Boolean);
  const list = rows.filter((one) => !one.out);
  const sizeByCustomer = new Map(list.filter((one) => one.customerId && one.size !== NO_SIZE).map((one) => [`${one.customerId}:${one.service}`, one.size]));
  const visits = await sizedVisits(db, from, to, sizeByCustomer);
  const services = ['month', 'once'].flatMap((per) => SERVICES.map((service) => {
    const own = list.filter((one) => one.service === service && one.per === per);
    return own.length ? serviceRow(service, per, own, visits.filter((visit) => visit.key === service && visit.per === per)) : null;
  })).filter(Boolean);
  return {
    from,
    to,
    targetPct: TARGET_PCT,
    services,
    bundles: count(rows, (one) => one.out === 'bundles'),
    competitors: await require('./competitor-prices').getCompetitorPrices(db, { from, now }),
  };
}

module.exports = { getPriceStudy, verdictOf };
