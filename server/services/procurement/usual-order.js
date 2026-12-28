/**
 * procurement/usual-order.js — what we usually buy at SiteOne and are about due for this week (owner 2026-12-26: "a suggested
 * weekly order"). READ ONLY: the cart offers it with its own Add button; nothing here adds a line or orders.
 *
 * Judged from SiteOne's invoices and the visits booked in the next 7 days, never from shelf counts (half the shelf was never
 * counted). Of the ten products bought on the most days in a year, one is offered when it was bought on three days or more in
 * the six weeks before this Monday and we have not stopped buying it. How many = what a week takes (the buying pace, or the
 * booked visits when they take more), less what the last purchase still covers and what was bought since Monday.
 * One that is also running low is in both; the cart shows it once, in the usual order (order-cart.js).
 * Tried on Aug-Dec 2026: of 20 products it named in a week, 16 were bought that week; 40 containers against 38 bought.
 */
const db = require('../../models/db');
const logger = require('../logger');
const { convertInventoryQuantity } = require('../inventory-units');
const { buildOrderSize, loadVerifiedPackSizes } = require('../inventory-order-sizes');
const { addETDays, etDateString, etWeekStart } = require('../../utils/datetime-et');

const TOP_PRODUCTS = 10;
const PACE_DAYS = 42;
const MIN_BUY_DAYS = 3;
const STOPPED_GAPS = 2; // no purchase for twice the usual gap (two weeks at least) = we stopped buying it
const STOPPED_MIN_DAYS = 14;
const NOISE = 0.05;
const DAY_MS = 24 * 60 * 60 * 1000;
const daysBetween = (from, to) => Math.round((Date.parse(to) - Date.parse(from)) / DAY_MS);
const sum = (rows) => rows.reduce((total, row) => total + row.quantity, 0);

// One row a day a product was bought, oldest first.
function byDay(lines) {
  const days = new Map();
  for (const { paidOn, quantity } of lines) days.set(paidOn, (days.get(paidOn) || 0) + quantity);
  return [...days].map(([on, quantity]) => ({ on, quantity })).sort((a, b) => a.on.localeCompare(b.on));
}

/** How many containers of one product to buy this week, or 0. `booked`: containers the next 7 days' visits take. */
function dueCount({ days, monday, booked = 0 }) {
  const from = etDateString(addETDays(new Date(`${monday}T12:00:00Z`), -PACE_DAYS));
  const past = days.filter((day) => day.on >= from && day.on < monday);
  if (past.length < MIN_BUY_DAYS) return 0;
  const last = past[past.length - 1];
  const gap = daysBetween(past[0].on, last.on) / (past.length - 1);
  const since = daysBetween(last.on, monday);
  if (since > Math.max(STOPPED_MIN_DAYS, STOPPED_GAPS * gap)) return 0;
  const pace = sum(past) / daysBetween(past[0].on, monday);
  const left = Math.max(0, last.quantity - pace * since);
  const bought = sum(days.filter((day) => day.on >= monday));
  return Math.max(0, Math.round(Math.max(pace * 7, booked) - left - NOISE) - bought);
}

// The container a product is ordered in, in ounces, to hold against the size an invoice line names.
const ouncesOf = (size) => ['oz', 'fl_oz'].map((to) => convertInventoryQuantity(size.amountPerUnit, size.unit, to)).find((n) => n != null) ?? null;
const sameContainer = (ounces, line) => line.ounces != null && Math.abs(line.ounces - ounces) <= ounces * 0.02;

async function readBoughtByProduct(knex, now) {
  const { loadItems, ouncesIn, isOneContainer } = require('../price-scan/invoice-check');
  const { items, lines } = await loadItems({ conn: knex, now });
  const productOf = new Map(items.flatMap((item) => item.titles.map((title) => [title, item.productId])));
  const bought = new Map();
  for (const line of lines) {
    const id = productOf.get(line.title);
    const sized = { ...line, ounces: ouncesIn(line.title) };
    if (id && isOneContainer(sized)) bought.set(String(id), [...(bought.get(String(id)) || []), sized]);
  }
  return bought;
}

const dayText = (ymd) => new Date(`${ymd}T12:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });

function usualItem({ product, row, packSize, lines, need, monday }) {
  const size = buildOrderSize(row, packSize);
  const ounces = size ? ouncesOf(size) : null;
  // The cart buys at the store of the picked price: a product now cheaper elsewhere is not part of a SiteOne order.
  if (!ounces || product.hold || !/^siteone\b/i.test(product.picked?.row?.vendor_name || '')) return null;
  const days = byDay(lines.filter((line) => sameContainer(ounces, line)));
  const count = dueCount({ days, monday, booked: (need || 0) / size.amountPerUnit });
  if (!count) return null;
  const last = days[days.length - 1];
  return { productId: String(row.id), name: product.name, usual: true, buyQty: count * size.amountPerUnit, note: `Bought on ${days.length} days in the past year, last ${dayText(last.on)}` };
}

/** This week's usual SiteOne order. `needs`: Map(product id -> what the next 7 days take, in stock units). A failed read = none. */
async function readUsualOrder({ knex = db, now = new Date(), needs = new Map() } = {}) {
  try {
    const bought = await readBoughtByProduct(knex, now);
    const top = [...bought].sort((a, b) => byDay(b[1]).length - byDay(a[1]).length || sum(b[1]) - sum(a[1])).slice(0, TOP_PRODUCTS);
    const ids = top.map(([id]) => id);
    if (!ids.length) return [];
    const [rows, packSizes, products] = await Promise.all([
      knex('products_catalog').whereIn('id', ids).where('active', true).whereNot('no_restock', true).select('id', 'inventory_unit', 'container_size'),
      loadVerifiedPackSizes(knex, ids), require('./weekly-buy-list').readPlanProducts({ knex, ids, now }),
    ]);
    const monday = etWeekStart(now);
    return rows.map((row) => ({ row, id: String(row.id) })).filter(({ id }) => products.has(id))
      .map(({ row, id }) => usualItem({ product: products.get(id), row, packSize: packSizes[row.id] || null, lines: bought.get(id), need: needs.get(id), monday }))
      .filter(Boolean);
  } catch (err) {
    logger.warn(`[usual-order] not worked out, the cart shows none: ${err.message}`);
    return [];
  }
}

module.exports = { dueCount, byDay, readUsualOrder };
