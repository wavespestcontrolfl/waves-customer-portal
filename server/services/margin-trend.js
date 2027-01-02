/**
 * Pricing > Margins, the chart: how far each service was over or under its target margin in each closed month. Read-only.
 * It works out nothing of its own. A month is the rows of the screen for that month alone (margin-rows.js, planned-margins.js), at today's
 * targets, over the visits that have one.
 */
const { monthlyMargins } = require('./real-margins');
const { besideMadeIn, plannedServices } = require('./planned-margins');
const { offeredServices } = require('./margin-rows');

const FEW = 5; // visits: under this one job moves a month's margin too far to say anything
const POINTS = 3; // months with a figure, before a service has a line
// No one-time service has five visits in most months, so they are one line (owner 2027-01-02).
const ONE_TIME = 'One-time services';

const sum = (list, valueOf) => list.reduce((total, item) => total + valueOf(item), 0);
const nameOf = ({ heading, of }) => ({ Recurring: of, 'One-time': ONE_TIME })[heading];

/** One month of some lines of the screen. No figure where it would mislead: few visits, nothing billed, no products on any of them, or
 * most of their time not recorded, as before the truck had GPS. */
function monthOf(month, lines) {
  const aimed = lines.map(({ should, made, planned = made }) => ({ should, made: planned })).filter(({ should, made }) => should && made?.visits);
  const count = (part) => sum(aimed, ({ made }) => made[part]);
  const [visits, noProducts] = [count('visits'), count('noProducts')];
  const over = (side, part) => sum(aimed, (line) => line[side][part] * line.made.visits);
  const unknown = visits < FEW || !(over('made', 'price') > 0) || noProducts === visits || (count('noTime') + count('estimatedTime')) * 2 > visits;
  const pct = (side) => (unknown ? null : Math.round((over(side, 'kept') / over(side, 'price')) * 1000) / 10);
  return { month, visits, noProducts, margin: pct('made'), target: pct('should'), short: unknown ? 0 : over('should', 'kept') - over('made', 'kept') };
}

const known = ({ margin }) => margin != null;

/** The services with enough months to draw, the one the most dollars short in its last month first. */
function trendLines(months) {
  const names = new Set(months.flatMap(({ lines }) => lines.filter(({ made }) => made?.visits).map(nameOf)).filter(Boolean));
  const first = months.findIndex(({ lines }) => [...names].some((name) => known(monthOf('', lines.filter((line) => nameOf(line) === name)))));
  return [...names].map((name) => ({ name, months: months.slice(Math.max(0, first)).map(({ month, lines }) => monthOf(month, lines.filter((line) => nameOf(line) === name))) }))
    .filter((service) => service.months.filter(known).length >= POINTS)
    .sort((a, b) => b.months.findLast(known).short - a.months.findLast(known).short)
    .map((service) => ({ ...service, months: service.months.map(({ short: _short, ...month }) => month) }));
}

/** { lines: [{ name, months: [{ month, visits, noProducts, margin, target }] }] }, the closed months of the last year from the first with a figure. */
function getMarginTrend(db, { now = new Date() } = {}) {
  return db.transaction(async (trx) => {
    const { buyerRate, programs, months } = await monthlyMargins(trx, { now });
    const planned = await plannedServices(trx, { now, known: { buyerRate, programs } });
    const beside = await besideMadeIn(trx, planned, months, await offeredServices(trx));
    return { lines: trendLines(months.map(({ month }, i) => ({ month, lines: beside[i] }))) };
  }, { isolationLevel: 'repeatable read', readOnly: true });
}

module.exports = { getMarginTrend, trendLines };
