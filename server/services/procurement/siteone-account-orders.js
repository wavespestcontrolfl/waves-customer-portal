/**
 * procurement/siteone-account-orders.js — what the SiteOne account says of our orders (owner 2027-01-01).
 *
 * SiteOne has no feed. Its emails and the card charge say only that something happened, so they are the signal and the account is
 * what is read: the office Mac opens the orders, look only (siteone-order-pages.js), when
 *   - SiteOne emails about an order, the portal places one, or a SiteOne card charge fits no order we know;
 *   - and every four hours while an order is open, or every hour while the page of a canceled one was not read.
 * Never at night, one look at a time, and a look that fails is tried again three times, an hour apart. The Mac's listener asks
 * (scripts/siteone-mac-listener.js) and its order run looks, after the orders (scripts/siteone-mac-order-run.js).
 *
 * Nothing here moves stock: only the invoice does (purchase-receipts/). With the Mac off or signed out, everything works from the
 * emails alone, as before. The office's server acts on what was saved (siteone-canceled.js).
 */
const db = require('../../models/db');
const logger = require('../logger');
const { buildOrderSize } = require('../inventory-order-sizes');
const { siteOneStop } = require('../truck-stops');
const { dateOnlyString } = require('../../utils/date-only');
const { etDateString, addETDays, etParts } = require('../../utils/datetime-et');

const READ_JOB = 'siteone-order-read';
const ORDER_SENDER = 'customersupport@ec.siteone.com';
const HOUR_MS = 60 * 60 * 1000;
const OPEN_EVERY_MS = 4 * HOUR_MS;
const RETRIES = 3;
const FIRST_HOUR = 6; // Eastern
const LAST_HOUR = 21;
const LOOK_BACK_DAYS = 30;
const CHARGE_DAYS = 10; // a card charge comes the day after the order is collected
const MAX_PAGES = 6; // order pages in one look

const isCanceled = (status) => /^cancell?ed$/i.test(status);
const isOpen = (status) => !isCanceled(status) && !/^closed$/i.test(status);
const since = (now, days) => etDateString(addETDays(now, -days));

// Something new that an order could be behind, after the last look.
async function signalSince(conn, at, now) {
  const emailed = await conn('emails').where({ from_address: ORDER_SENDER }).where('created_at', '>', at).whereRaw("subject ~* '\\yorder\\y'").first('id');
  if (emailed) return 'email';
  if (await conn('vendor_orders').where({ adapter: 'siteone' }).where('placed_at', '>', at).first('id')) return 'order';
  const charge = await conn('bank_transactions as bt').where('bt.direction', 'debit').whereILike('bt.description', '%siteone%').where('bt.created_at', '>', at)
    .where('bt.txn_date', '>=', since(now, CHARGE_DAYS))
    .whereNotExists(conn('siteone_orders as so').whereRaw('so.total_cents = round(bt.amount * 100) AND so.placed_on BETWEEN bt.txn_date - ?::int AND bt.txn_date', [CHARGE_DAYS]))
    .first('bt.id');
  return charge ? 'charge' : null;
}

/** Why the Mac should look at the account now, or null. */
async function orderReadDue({ conn = db, now = new Date() } = {}) {
  const { hour } = etParts(now);
  if (hour < FIRST_HOUR || hour >= LAST_HOUR) return null;
  const last = await conn('job_health').where({ job_name: READ_JOB }).first('last_started_at', 'last_status', 'consecutive_failures');
  if (!last) return 'first';
  const signal = await signalSince(conn, last.last_started_at, now);
  if (signal) return signal;
  const age = now - last.last_started_at;
  if (last.last_status === 'failed') return last.consecutive_failures <= RETRIES && age >= HOUR_MS ? 'retry' : null;
  if (age < HOUR_MS) return null;
  if (await conn('siteone_orders').whereNotNull('canceled_at').whereNull('cancel_handled_at').whereNull('items').first('order_number')) return 'canceled';
  if (age < OPEN_EVERY_MS) return null;
  const rows = await conn('siteone_orders').where('placed_on', '>=', since(now, LOOK_BACK_DAYS)).distinct('status').pluck('status');
  return rows.some(isOpen) ? 'open' : null;
}

// Which orders' own pages to open: one that is open (its pick-up day can move), and one whose products we still need to name. Those never
// read come first, so with more than one look takes, each gets its turn.
async function pagesWanted(conn, orders, now) {
  const { waitingOrders } = require('./siteone-ready');
  const waiting = (await waitingOrders({ conn, now })).map(({ number }) => number);
  const read = new Set(await conn('siteone_orders').whereNotNull('items').pluck('order_number'));
  return orders.filter(({ placedOn }) => placedOn >= since(now, LOOK_BACK_DAYS))
    .filter(({ number, status }) => isOpen(status) || (!read.has(number) && (isCanceled(status) || waiting.includes(number))))
    .map(({ number }) => number).sort((a, b) => read.has(a) - read.has(b)).slice(0, MAX_PAGES);
}

// What the order's own page said, else what it said before. A canceled order's page says none of each product, so what was read while it was open stays.
function pageFacts({ status, details }, had) {
  if (!details) return { items: had.items, po_number: had.po_number, pickup_on: had.pickup_on };
  return { items: (isCanceled(status) && had.items) || details.items, po_number: details.poNumber || had.po_number, pickup_on: details.pickupOn };
}

/** Saves one look. Orders canceled before the first look ever are old news. */
async function saveOrders(orders, { conn = db, now = new Date() } = {}) {
  await conn.transaction(async (trx) => {
    const known = new Map((await trx('siteone_orders').orderBy('order_number').forUpdate().select('order_number', 'items', 'po_number', 'pickup_on', 'canceled_at')).map((row) => [row.order_number, row]));
    const rows = orders.map((order) => {
      const had = known.get(order.number) || {};
      const { items, ...facts } = pageFacts(order, had);
      const canceledAt = isCanceled(order.status) ? had.canceled_at || now : null;
      return {
        order_number: order.number, placed_on: order.placedOn, status: order.status, total_cents: order.totalCents, branch_store_id: order.branchStoreId,
        ...facts, items: items ? JSON.stringify(items) : null, canceled_at: canceledAt, cancel_handled_at: canceledAt && !known.size ? now : null, first_read_at: now, read_at: now,
      };
    });
    await trx('siteone_orders').insert(rows).onConflict('order_number').merge(['status', 'total_cents', 'branch_store_id', 'pickup_on', 'po_number', 'items', 'canceled_at', 'read_at']);
  });
}

/** One look at the account when one is due, saved: how many orders were read, or null. Never throws: an order run goes on without it, and job_health says why it failed. */
async function readAccountOrders({ conn = db, now = new Date(), readPages = require('./siteone-order-pages').readOrderPages } = {}) {
  const { recordLeaseFreeJobEnd } = require('../../utils/cron-lock');
  try {
    const why = await orderReadDue({ conn, now });
    if (!why) return null;
    const orders = await readPages({ wants: (listed) => pagesWanted(conn, listed, now), onSkipped: (err) => logger.warn(`[siteone-orders] ${err.message}`) });
    await saveOrders(orders, { conn, now });
    await recordLeaseFreeJobEnd(READ_JOB, now.getTime(), null);
    logger.info(`[siteone-orders] ${orders.length} orders read (${why})`);
    return orders.length;
  } catch (err) {
    logger.warn(`[siteone-orders] the account was not read: ${err.message}`);
    await recordLeaseFreeJobEnd(READ_JOB, now.getTime(), err);
    return null;
  }
}

// SiteOne item number -> our product, where just one of ours has it.
async function productsBySku(conn, rows) {
  const skus = [...new Set(rows.flatMap(({ items }) => items || []).map(({ sku }) => sku))];
  if (!skus.length) return new Map();
  const found = await conn('vendor_pricing as vp').join('vendors as v', 'v.id', 'vp.vendor_id').join('products_catalog as pc', 'pc.id', 'vp.product_id')
    .whereRaw("lower(v.name) = 'siteone'").where('vp.is_active', true).whereIn('vp.vendor_sku', skus)
    .distinct('vp.vendor_sku', 'pc.id', 'pc.inventory_unit', 'pc.container_size', conn.raw("coalesce(nullif(pc.display_name, ''), pc.name) as name"));
  return new Map(skus.map((sku) => [sku, found.filter((row) => row.vendor_sku === sku)]).filter(([, same]) => same.length === 1).map(([sku, [product]]) => [sku, product]));
}

function shownItem({ sku, title, quantity }, bySku) {
  const product = bySku.get(sku);
  const size = product && buildOrderSize(product);
  return { productId: product ? String(product.id) : null, name: product?.name || title, amountText: size?.isPack ? `${quantity} × ${size.label}` : `Quantity ${quantity}`, sku, quantity };
}

/** Our orders of the last 30 days as the account lists them, by number: { number, status, open, canceledAt, poNumber, branchStoreId, placedOn, pickupOn, pageRead, items }. No price. */
async function accountOrders(conn, now = new Date()) {
  const rows = await conn('siteone_orders').where('placed_on', '>=', since(now, LOOK_BACK_DAYS)).orderBy('placed_on')
    .select('order_number', 'status', 'canceled_at', 'po_number', 'branch_store_id', 'placed_on', 'pickup_on', 'items');
  const bySku = await productsBySku(conn, rows);
  return new Map(rows.map((row) => [row.order_number, {
    number: row.order_number, status: row.status, open: isOpen(row.status), canceledAt: row.canceled_at, poNumber: row.po_number, branchStoreId: row.branch_store_id,
    placedOn: dateOnlyString(row.placed_on), pickupOn: row.pickup_on && dateOnlyString(row.pickup_on), pageRead: Boolean(row.items),
    items: (row.items || []).filter(({ quantity }) => quantity > 0 || row.canceled_at).map((item) => shownItem(item, bySku)),
  }]));
}

const asProducts = (items) => items.map(({ productId, name, amountText }) => ({ productId, name, amountText }));
const stopOf = (order) => siteOneStop(order.branchStoreId);

module.exports = { READ_JOB, orderReadDue, saveOrders, readAccountOrders, accountOrders, asProducts, stopOf };
