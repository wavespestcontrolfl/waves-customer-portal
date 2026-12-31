/**
 * The Margins screen as it stood each morning (service_margin_days): one row per day, month and service, for the last three months.
 * Saved by the 5:35 AM snapshot job. The number checks (number-costs.js) hold the screen against the last save, to find a month
 * that moved although its visits are the same ones.
 */
const { etDateString } = require('../utils/datetime-et');
const { dateOnlyString } = require('../utils/date-only');
const { getRealMargins } = require('./real-margins');
const logger = require('./logger');

const JUMP_POINTS = 5;
const cents = (dollars) => Math.round(Number(dollars) * 100);
const allRows = (margins) => [...margins.services, ...margins.free];

/** Save today's figures. A second run the same day replaces the first, a service that has no visits left included. */
async function saveMarginDay({ now = new Date(), db = require('../models/db') } = {}) {
  const margins = await getRealMargins(db, { now });
  const day = etDateString(now);
  const rows = allRows(margins).flatMap((service) => service.months.map((month) => ({
    day,
    month: month.month,
    service_key: service.key,
    visits: month.visits,
    visits_mark: month.mark,
    billed: month.billed,
    products: month.products,
    other: month.other,
    yours_cost: month.yours?.cost ?? null,
    buyer_cost: month.buyer?.cost ?? null,
    buyer_rate: margins.buyerRate,
  })));
  await db.transaction(async (trx) => {
    await trx('service_margin_days').where({ day }).del();
    if (rows.length) await trx('service_margin_days').insert(rows);
  });
  logger.info(`[margin-days] saved ${rows.length} rows for ${day}`);
  return rows.length;
}

const showing = (billed, cost) => (billed > 0 ? `${Math.round(100 - (cost / billed) * 100)}%` : 'nothing billed');

/** JUMP_POINTS or more between two margins, in whole cents: |costA/billedA - costB/billedB| without dividing. */
function jumped(old, month) {
  const [billedWas, costWas, billed, cost] = [old.billed, old.buyer_cost, month.billed, month.buyer.cost].map(cents);
  if (billedWas > 0 !== billed > 0) return true; // it earned money and now it does not, or the other way round
  return billed > 0 && Math.abs(costWas * billed - cost * billedWas) * 100 >= JUMP_POINTS * billed * billedWas;
}

/** { day, moved }: the last day saved before today (null = none), and the months whose Buyer margin moved since then with the very same visits
 * and the same rate: a cost, price or bill was changed after the fact. */
async function movedMonths(db, margins, today) {
  const saved = await db('service_margin_days').whereRaw('day = (SELECT MAX(day) FROM service_margin_days WHERE day < ?)', [today]);
  const before = new Map(saved.map((row) => [`${row.month}:${row.service_key}`, row]));
  const moved = allRows(margins).flatMap((service) => service.months.map((month) => ({ service, month, old: before.get(`${month.month}:${service.key}`) })))
    .filter(({ month, old }) => old?.buyer_cost != null && old.visits_mark === month.mark && Math.abs(old.buyer_rate - margins.buyerRate) < 0.01 && month.buyer && jumped(old, month))
    .map(({ service, month, old }) => ({ name: service.name, month: month.month, was: showing(old.billed, old.buyer_cost), now: showing(month.billed, month.buyer.cost) }));
  return { day: saved.length ? dateOnlyString(saved[0].day) : null, moved };
}

/** The 5:35 AM job: the monthly snapshots, then the day's margins, which are saved even when the snapshots failed.
 * Last, the staff alerts for a product list that no longer matches its protocol. */
async function runMorningFinancials() {
  try {
    await require('./monthly-financial-snapshot').runDailyFinancialSnapshots();
  } finally {
    await saveMarginDay();
  }
  await require('./protocol-list-watch').watchProtocolLists();
}

module.exports = { movedMonths, runMorningFinancials, saveMarginDay };
