/**
 * procurement/amazon-order-emails.js — what Amazon emails about an order after it was placed (owner 2027-01-01): that it is late, with
 * the new day when Amazon gives one, and that it was canceled. Shipped and Delivered are purchase-receipts/'s.
 *
 * Only an order of a product we stock counts; the office buys other things there too. The sender of an email is typed text, so one that
 * Gmail could not confirm is not read.
 */
const db = require('../../models/db');
const logger = require('../logger');
const { hasAlignedAuth } = require('../email/inbox-hygiene');
const { domainFromAddress } = require('../email/spam-blocker');
const { extractText, parseAmazonOrder, AMAZON_SHIPPED_FROM, AMAZON_DELIVERY_FROM } = require('../purchase-receipts/amazon-delivery-parser');
const { matchTitleInCatalog, loadMatchCatalog } = require('../purchase-receipts/product-matcher');
const { storeLines, reopenByHand, tellOffice } = require('./siteone-canceled');
const { findLiveRestockRequest } = require('./live-restock-request');
const { addETDays } = require('../../utils/datetime-et');

const LATE_FROM = 'no-reply@amazon.com';
const LATE_DAYS = 60; // after this it is no longer followed, and its notice says so
const CANCEL_DAYS = 3;
const LATE = /^(Delay in shipping your order|Delivery estimate update for your Amazon order)/i;
const CANCELED = /^Items? cancell?ed successfully/i;

// "Now Arriving Tuesday, November 17, 2026 at 3:00 am - Wednesday, November 18, 2026 at 3:00 am": the last of its days.
function arrivesBy(text) {
  const day = (/^\s*Now Arriving\b(.*)$/im.exec(text)?.[1].match(/[A-Z][a-z]+ \d{1,2}, \d{4}/g) || []).pop();
  const at = day ? new Date(`${day} 12:00 UTC`) : null;
  return at && !Number.isNaN(at.getTime()) ? at.toISOString().slice(0, 10) : null;
}

async function amazonEmails(conn, { days, now }) {
  const rows = await conn('emails').whereIn(conn.raw('lower(from_address)'), [LATE_FROM, AMAZON_SHIPPED_FROM, AMAZON_DELIVERY_FROM]).where('received_at', '>=', addETDays(now, -days))
    .whereRaw("subject ~* '^(delay in shipping|delivery estimate update|shipped:|delivered:|items* cancel)'").orderBy('received_at')
    .select('id', 'from_address', 'subject', 'body_text', 'body_html', 'received_at', 'authentication_results');
  return rows.filter((email) => hasAlignedAuth(email.authentication_results, domainFromAddress(email.from_address)));
}

// The products we stock that an email names, each with how many. `catalog`: loadMatchCatalog, read once in a pass.
const stocked = (items, catalog) => items.map(({ title, quantity }) => ({ quantity, ...matchTitleInCatalog(title, catalog) })).filter(({ matched }) => matched).map(({ product, quantity }) => ({ ...product, quantity }));

const saysLate = (email) => LATE.test(email.subject) && /Your Shipment is Delayed/i.test(extractText(email));

// What is still late in one order, product by product: its boxes ship apart. An email that names no product cannot say which box it is
// about, so it counts for all of them.
function stillLate(emails, catalog) {
  const late = new Map();
  for (const email of emails) {
    const { items } = parseAmazonOrder(email);
    const by = arrivesBy(extractText(email));
    const isLate = saysLate(email);
    if (!isLate && !items.length) late.clear();
    for (const { id, name } of stocked(items, catalog)) {
      if (isLate) late.set(id, { name, by });
      else late.delete(id);
    }
  }
  return [...late.values()];
}

/** The orders with a product Amazon last said is late: { number, by, names }. What shipped, came or was canceled since is not. `by` is the last of their days, or null while one has none. */
async function lateAmazonOrders({ conn = db, now = new Date() } = {}) {
  const emails = (await amazonEmails(conn, { days: LATE_DAYS, now })).map((email) => ({ ...email, number: parseAmazonOrder(email).orderNumber }));
  const numbers = [...new Set(emails.filter(saysLate).map(({ number }) => number).filter(Boolean))];
  if (!numbers.length) return [];
  const catalog = await loadMatchCatalog(conn);
  const orders = numbers.map((number) => {
    const late = stillLate(emails.filter((email) => email.number === number), catalog);
    const days = late.map(({ by }) => by);
    return { number, by: days.includes(null) ? null : days.sort().pop(), names: late.map(({ name }) => name) };
  });
  return orders.filter(({ names }) => names.length);
}

// The one staff marked as ordered before Amazon canceled it. One bought since, or from another store, is a need already met.
const isFor = (email) => (live) => (!live.vendor || /amazon/i.test(live.vendor)) && new Date(live.metadata.lastManualAction.recordedAt) < email.received_at;

async function returnCanceled(email, { conn, now, catalog }) {
  const { orderNumber, items } = parseAmazonOrder(email);
  const products = orderNumber ? stocked(items, catalog) : [];
  if (!products.length) return;
  const key = `amazon-${email.id}`;
  await conn.transaction(async (trx) => {
    await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [`cart-stopped:${key}`]);
    if (await trx('notifications').whereRaw("metadata->>'dedupeKey' = ?", [`cart-stopped:${key}`]).first('id')) return;
    const requestIds = [];
    const lines = await storeLines(trx, products.map(({ id, quantity }) => ({ productId: String(id), quantity })), now);
    for (const id of [...new Set(products.map((product) => product.id))].sort()) {
      await trx('products_catalog').where({ id }).forUpdate().first('id');
      requestIds.push(await reopenByHand(trx, await findLiveRestockRequest(trx, id), { now, canceled: lines.find((line) => line.product_id === id), when: isFor(email) }));
    }
    await tellOffice(trx, { key, action: `Amazon order ${orderNumber} was canceled`, names: products.map(({ name }) => name) }, requestIds.filter(Boolean));
  });
}

/** Each order Amazon canceled: what staff marked as ordered goes back in the cart, with one notice. Never throws: one that fails is tried again on the next pass. */
async function returnCanceledAmazonOrders({ conn = db, now = new Date() } = {}) {
  try {
    const emails = (await amazonEmails(conn, { days: CANCEL_DAYS, now })).filter(({ subject }) => CANCELED.test(subject));
    if (!emails.length) return;
    const catalog = await loadMatchCatalog(conn);
    for (const email of emails) {
      await returnCanceled(email, { conn, now, catalog }).catch((err) => logger.error(`[amazon-order-emails] canceled order in email ${email.id} not handled: ${err.message}`));
    }
  } catch (err) {
    logger.warn(`[amazon-order-emails] canceled orders not read: ${err.message}`);
  }
}

module.exports = { lateAmazonOrders, returnCanceledAmazonOrders };
