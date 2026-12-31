/**
 * procurement/sale-days.js — the days stores usually run sales, and which low products can wait for the next one
 * (owner 2026-12-26: sale-day advice such as "wait for Presidents' Day"). READ ONLY, words only: a product that can wait
 * stays on the list, and nothing here says what a sale will save, because nobody knows before it opens.
 *
 * "Can wait" needs the stock (with what is on order) to outlast the sale by a week for delivery, at the faster of our
 * recent use and what the visits booked until then take. A product booked visits run short of never waits.
 */
const db = require('../../models/db');
const logger = require('../logger');
const { addETDays, etDateString, etNthWeekdayOfMonth, etParts } = require('../../utils/datetime-et');

const WAIT_DAYS = 21; // a sale further off than this is not worth waiting for
const DELIVERY_DAYS = 7;
const REMIND_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;

const daysBetween = (from, to) => Math.round((Date.parse(to) - Date.parse(from)) / DAY_MS);
const fixed = (year, month, day) => new Date(Date.UTC(year, month - 1, day, 12));
const span = (name, start, before, after, store = null) => ({ name, from: etDateString(addETDays(start, -before)), to: etDateString(addETDays(start, after)), store });

// SiteOne's early-order programs open September 1 (the monthly programs check reads their real dates).
const salesOfYear = (year) => [
  span('New Year', fixed(year, 1, 1), 2, 1),
  span("Presidents' Day", etNthWeekdayOfMonth(year, 2, 3, 1), 3, 0),
  span('Memorial Day', etNthWeekdayOfMonth(year, 5, 5, 1), 3, 0),
  span('July 4', fixed(year, 7, 4), 2, 1),
  span('SiteOne early-order', fixed(year, 9, 1), 0, 6, 'siteone'),
  span('Labor Day', etNthWeekdayOfMonth(year, 9, 1, 1), 3, 0),
  span('Black Friday', etNthWeekdayOfMonth(year, 11, 4, 4), -1, 4),
];

/** Sales not over yet, soonest first: { name, from, to, store }, ET dates; `store` when only that store runs it. */
function comingSales(now = new Date()) {
  const { year } = etParts(now);
  const today = etDateString(now);
  return [...salesOfYear(year), ...salesOfYear(year + 1)].filter((sale) => sale.to >= today).sort((a, b) => a.from.localeCompare(b.from));
}

const soldAt = (sale, vendorName) => !sale.store || String(vendorName || '').toLowerCase().startsWith(sale.store);

/** The sale about a week off or on now, for the list's own reminder, or null. */
function saleToWatch(now = new Date(), vendorNames = []) {
  const today = etDateString(now);
  const sale = comingSales(now).find((s) => daysBetween(today, s.from) <= REMIND_DAYS && (!s.store || vendorNames.some((name) => soldAt(s, name))));
  return sale ? { ...sale, on: sale.from <= today } : null;
}

/** The next sale one product could wait for, or null. */
function saleToWaitFor(vendorName, now = new Date()) {
  const today = etDateString(now);
  const next = comingSales(now).find((sale) => soldAt(sale, vendorName));
  return next && next.from > today && daysBetween(today, next.from) <= WAIT_DAYS ? next : null;
}

const stockNeededUntil = (sale) => etDateString(addETDays(new Date(`${sale.to}T12:00:00Z`), DELIVERY_DAYS));

/** Whether `supply` outlasts the sale. `dailyUse` null = our use is not known, so it never waits. */
function lastsPast({ sale, supply, dailyUse, booked = 0, now = new Date() }) {
  if (dailyUse == null || !(supply > 0)) return false;
  const days = daysBetween(etDateString(now), stockNeededUntil(sale)) + 1;
  return supply > Math.max(dailyUse * days, booked);
}

async function markWaits(waits, { knex, now, toDate }) {
  const { readFullDemand } = require('./weekly-buy-list');
  const booked = await readFullDemand({ knex, now, fromDate: etDateString(now), toDate });
  // Counted again after the visits were read: one finished in between must not leave its stock in and its need out.
  const counted = await knex('products_catalog').whereIn('id', waits.map((c) => c.item.productId)).select('id', 'inventory_on_hand');
  const onHand = new Map(counted.map((row) => [String(row.id), Number(row.inventory_on_hand)]));
  const supplyOf = ({ item, supply }) => Math.min(supply, onHand.get(String(item.productId)) + (item.onOrder || 0));
  for (const c of waits.filter((w) => lastsPast({ ...w, supply: supplyOf(w), booked: booked.get(String(w.item.productId)) || 0, now }))) {
    c.item.waitFor = { name: c.sale.name, from: c.sale.from, to: c.sale.to };
  }
}

/**
 * Adds `waitFor` ({ name, from, to }) to each low item that can wait. `candidates`: [{ item, reason, dailyUse }].
 * The booked visits are planned only when a sale is near. A failed read gives no advice and never costs the list.
 */
async function addSaleWaits(candidates, { knex = db, now = new Date() } = {}) {
  const waits = candidates
    .filter(({ item, reason }) => reason === 'level' && !item.activeDeal)
    .map((c) => ({ ...c, supply: c.item.onHand + (c.item.onOrder || 0), sale: saleToWaitFor(c.item.vendorName, now) }))
    .filter((c) => c.sale && lastsPast({ ...c, now }));
  if (!waits.length) return;
  try {
    for (const toDate of new Set(waits.map((c) => stockNeededUntil(c.sale)))) {
      await markWaits(waits.filter(({ sale }) => stockNeededUntil(sale) === toDate), { knex, now, toDate });
    }
  } catch (err) {
    for (const { item } of waits) delete item.waitFor;
    logger.warn(`[sale-days] booked visits not read, no advice to wait: ${err.message}`);
  }
}

const dayText = (ymd) => new Date(`${ymd}T12:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
const waitText = (waitFor) => (waitFor ? `can wait for ${waitFor.name} sales, about ${dayText(waitFor.from)}` : null);
const watchText = (sale) => (sale ? `${sale.name} sales ${sale.on ? `usually run until about ${dayText(sale.to)}` : `usually start about ${dayText(sale.from)}`}. Check the store's price before you buy.` : null);

module.exports = { comingSales, saleToWatch, saleToWaitFor, lastsPast, addSaleWaits, waitText, watchText };
