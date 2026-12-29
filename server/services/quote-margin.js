/**
 * What a price not yet sold would leave, from the costs on file (tool `quote_margin`). Read-only: it changes and suggests no price.
 *
 * It holds no rate of its own. Every line comes from the module that already owns it:
 *   labor         job costing's standard minutes for the service and home, at the pricing labor rate, van included (labor-rate.js)
 *   drive         the Average Drive Time that prices are built on (pricing_config), not the shorter planned drive of Pricing > Margins
 *   products      planned-costs.js at today's prices: the lawn step of the month, or the stored list; else what that service's finished
 *                 visits averaged over a year (customer-margins.js)
 *   office fee    the yearly office cost of one service (pricing_config), split over its visits
 *   return visits the free ones of the last year, for every service together, split over the visits that were paid
 *
 * `margin_pct` is the definition in docs/pricing/POLICY.md: labor, products, drive and office fee. The return visits are not in that
 * definition, so they get a margin of their own. A cost that is not known leaves both margins empty, never a cost of $0.
 */
const { addETDays, etDateString } = require('../utils/datetime-et');
const pricingEngine = require('./pricing-engine');
const { LAWN_ROUNDS_9 } = require('./lawn-rounds');
const { averageProducts, costOf } = require('./customer-margins');
const jobCosting = require('./job-costing');
const { resolveConfiguredLaborRate } = require('./labor-rate');
const { PLANNED_DRIVE_MINUTES, quotedProducts } = require('./planned-costs');
const { pricedVisits, serviceKeyOf, serviceName } = require('./real-margins');
const { lawnRoundsSeriesPattern } = require('./recurring-appointment-seeder');

const FEW_VISITS = 10; // the Margins screen's own line for "too few visits"
const SETTINGS = { global_labor_rate: 'labor rate', global_drive_time: 'drive time', global_admin_annual: 'office fee' };

const toCents = (dollars) => Math.round(Number(dollars) * 100);
const dollars = (cents) => (cents == null ? null : Math.round(cents) / 100);
const sum = (list, valueOf) => list.reduce((total, item) => total + valueOf(item), 0);
const pct = (billed, cost) => (cost == null ? null : Math.round(((billed - cost) / billed) * 1000) / 10);
const mean = (list) => (list.some((value) => value == null) ? null : sum(list, (value) => value) / list.length);

/** The name of a service without how often it comes: a palm injection is no shrub visit, though Pricing > Margins has them in one row. */
const sameService = (name) => String(name).toLowerCase().replace(/&/g, 'and').replace(/\b(quarterly|(bi-?)?monthly|(semi-?)?annual(ly)?|every \d+ weeks|service|program|plan)\b/g, '').replace(/[^a-z]+/g, ' ').trim();

/** A product nobody costed, or a visit with nothing logged that should have used some, is not free. */
const productsKnown = (visit) => !visit.noProducts && visit.listed.every((used) => Number(used.line) > 0 || Number(used.unit_cost) > 0);

/** The year behind the averages: what each service's visits used, and what the free return visits cost for each paid one. */
async function lastYear(db, now) {
  const [from, to] = [etDateString(addETDays(now, -365)), etDateString(now)];
  const { visits } = await pricedVisits(db, from, to);
  const returns = visits.filter((visit) => visit.key === 'returns');
  const paid = visits.filter((visit) => visit.billed > 0);
  // A return visit with an unknown cost counts as the average of the others. With none known, there is no figure.
  const known = returns.filter((visit) => productsKnown(visit) && !visit.noTime);
  const each = returns.length ? sum(known, costOf) / known.length : 0;
  return { from, to, visits, returns, known, paid, perPaidVisit: paid.length && Number.isFinite(each) ? (each * returns.length) / paid.length : null };
}

/** Products of one visit in each month: planned where a plan exists, else the service's average. */
async function productsByMonth(db, quote, year) {
  const planned = await quotedProducts(db, quote);
  if (planned) return { ...planned, from: planned.list };
  const done = year.visits.filter((visit) => visit.key === quote.key && sameService(visit.serviceType) === sameService(quote.serviceType));
  const own = done.filter(productsKnown);
  const average = averageProducts(own).get(quote.key) ?? null;
  return {
    months: quote.months.map((month) => ({ month, cents: average })),
    ids: [],
    missing: [],
    from: own.length ? `average of ${own.length} finished ${quote.serviceType} visits, ${year.from} to ${year.to}` : 'none on file',
    few: own.length < FEW_VISITS,
    leftOut: done.length - own.length,
  };
}

/** The products behind the cost, each with today's price and the day it was last checked. */
async function priceDates(db, ids) {
  const rows = await db('products_catalog as pc').leftJoin('vendor_pricing as vp', 'vp.id', 'pc.best_vendor_pricing_id').whereIn('pc.id', ids).orderBy('pc.name')
    .select('pc.name', 'pc.best_price', 'pc.best_price_status', db.raw("to_char(COALESCE(vp.last_checked_at, pc.best_price_updated_at) AT TIME ZONE 'America/New_York', 'YYYY-MM-DD') as day"));
  return rows.map((row) => ({ product: row.name, price: row.best_price == null ? null : Number(row.best_price), price_date: row.day, price_is_current: row.best_price_status === 'current' }));
}

async function settingDates(db) {
  const rows = await db('pricing_config').whereIn('config_key', Object.keys(SETTINGS))
    .select('config_key', db.raw("to_char(updated_at AT TIME ZONE 'America/New_York', 'YYYY-MM-DD') as day"));
  return Object.fromEntries(rows.map((row) => [SETTINGS[row.config_key], row.day]));
}

/** The visits as they would be booked, on the 15th of each month. A home's nine-visit lawn plan goes by rounds, not months (lawn-rounds.js). */
function bookedVisits({ key, serviceType, visitsPerYear, months }, now) {
  const { pattern } = key === 'lawn' && visitsPerYear === 9 ? lawnRoundsSeriesPattern({ serviceType, pattern: 'every_6_weeks', visitsPerYear }) : {};
  return months.map((month) => ({
    month, service_type: serviceType, scheduled_date: `${etDateString(now).slice(0, 4)}-${String(month).padStart(2, '0')}-15`, recurring_pattern: pattern,
  }));
}

function minutesOf(quote, visit) {
  if (quote.minutesOnJob > 0) return quote.minutesOnJob;
  const { home, ground, lawn, beds } = quote.sizes;
  return jobCosting.standardLaborMinutesFor({
    ...visit, property_sizing: { homeSqFt: home, groundSqFt: ground || home, turfSqFt: lawn, bedSqFt: beds },
  });
}

function notesFor(quote, { products, year, minutes }) {
  return [
    minutes.includes(null) && 'This service has no standard time. Ask again with minutes_on_job.',
    products.missing.length && `No price or amount on file for: ${products.missing.join(', ')}. The products cost is not known.`,
    !products.missing.length && products.months.some(({ cents }) => cents == null) && 'No products cost is on file for this service.',
    quote.booked[0].recurring_pattern === LAWN_ROUNDS_9 && 'A nine-visit lawn goes by rounds. Each month here is the round its 15th falls in.',
    products.leftOut > 0 && `${products.leftOut} finished visits are left out of the products average: a product on them has no cost, or none was logged.`,
    products.noSize && 'No size was given for the area this service treats, so the products are the stored amount for a standard one.',
    products.few && `The products cost comes from fewer than ${FEW_VISITS} visits.`,
    quote.visitsPerYear === 1 && 'The whole yearly office fee is on this one visit.',
    `Pricing > Margins plans ${PLANNED_DRIVE_MINUTES} minutes of driving and has no office fee in a service. Do not compare its margins with this one.`,
    year.perPaidVisit != null && `Return visits: ${year.returns.length} free ones for ${year.paid.length} paid visits, all services together, ${year.from} to ${year.to}.`,
    year.returns.length > year.known.length && `${year.returns.length - year.known.length} of those return visits have no known cost${year.known.length ? ' and count as the average of the others' : ', so there is no margin after return visits'}.`,
    'Bought supplies, card fees and sales tax are not in it.',
  ].filter(Boolean);
}

async function readQuoteMargin(db, asked, now) {
  const quote = { ...asked, key: serviceKeyOf({ service_type: asked.serviceType, revenue: asked.price }) };
  quote.booked = bookedVisits(quote, now);
  const { ADMIN_ANNUAL, MARGIN_FLOOR } = pricingEngine.constants.GLOBAL;
  const rate = await resolveConfiguredLaborRate(db, { preferPricingConfig: true });
  const year = await lastYear(db, now);
  const products = await productsByMonth(db, quote, year);
  const minutes = quote.booked.map((visit) => minutesOf(quote, visit));
  const billed = toCents(quote.price);
  const atRate = (spent) => (spent / 60) * rate * 100;
  const drive = atRate(jobCosting.standardDriveMinutes());
  const office = toCents(ADMIN_ANNUAL) / quote.visitsPerYear;
  const costOfVisit = (labor, used) => (labor == null || used == null ? null : labor + drive + used + office);
  const months = products.months.map(({ month, cents }, i) => {
    const labor = minutes[i] == null ? null : atRate(minutes[i]);
    return { month, minutes_on_job: minutes[i], labor, products: cents, cost: costOfVisit(labor, cents) };
  });
  const [labor, used, cost] = ['labor', 'products', 'cost'].map((part) => mean(months.map((month) => month[part])));
  const withReturns = cost == null || year.perPaidVisit == null ? null : cost + year.perPaidVisit;
  return {
    service: serviceName(quote.key),
    price_per_visit: quote.price,
    visits_per_year: quote.visitsPerYear,
    cost_per_visit: { labor: dollars(labor), drive: dollars(drive), products: dollars(used), office_fee: dollars(office), total: dollars(cost), return_visits: dollars(year.perPaidVisit) },
    margin_pct: pct(billed, cost),
    margin_after_return_visits_pct: pct(billed, withReturns),
    review_line_pct: Math.round(MARGIN_FLOOR * 100),
    by_month: months.map((month) => ({
      month: month.month, minutes_on_job: month.minutes_on_job, labor: dollars(month.labor), products: dollars(month.products), margin_pct: pct(billed, month.cost),
    })),
    where_from: {
      labor_rate_per_hour: rate,
      drive_minutes: jobCosting.standardDriveMinutes(),
      office_fee_per_year: ADMIN_ANNUAL,
      settings_last_changed: await settingDates(db),
      products: products.from,
      product_prices: await priceDates(db, products.ids),
    },
    notes: notesFor(quote, { products, year, minutes }),
  };
}

/** One database state for every read, as on the Margins screen. `price` is for one visit, before tax and after discounts. */
async function getQuoteMargin(db, asked, { now = new Date() } = {}) {
  if (pricingEngine.needsSync()) await pricingEngine.syncConstantsFromDB(db);
  return db.transaction((trx) => readQuoteMargin(trx, asked, now), { isolationLevel: 'repeatable read', readOnly: true });
}

module.exports = { getQuoteMargin };
