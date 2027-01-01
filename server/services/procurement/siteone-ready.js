/**
 * procurement/siteone-ready.js — SiteOne orders waiting to be picked up (owner 2026-12-30).
 *
 * SiteOne emails "Your SiteOne order #M... is ready to go." The inbox is copied every two minutes, and everything here is worked out
 * from those emails on each read. Only the Picked up tap is kept (siteone_pickups).
 *
 * Three things end the wait, each only after the order's newest email, since the rest of an order can be ready on another day: Picked
 * up, Done on the stop at its branch, and SiteOne's invoice, which is sent when the order is handed over. The stop someone added for it
 * then goes as well, once nothing else waits at that branch. An order SiteOne canceled is over whenever that was read: it has emailed
 * "ready" about one it had canceled.
 *
 * An order the portal placed is known by its products. The email is SiteOne's own, so the match is our PO or order number in it, else
 * that no other order can be out (onlyOneOut).
 *
 * Once the office Mac read the order on the account (siteone-account-orders.js, owner 2027-01-01), its PO, branch and products come from
 * there, for one placed on siteone.com too. Before that, or with the Mac off, such an order has its number alone.
 */
const db = require('../../models/db');
const logger = require('../logger');
const { hasAlignedAuth } = require('../email/inbox-hygiene');
const { domainFromAddress } = require('../email/spam-blocker');
const { orderAmountText } = require('../inventory-order-sizes');
const { restockMeta } = require('../inventory-restock-queue');
const { findSiteOneInvoiceEmails, emailInvoices } = require('../purchase-receipts/siteone-invoices');
const { stopError } = require('../truck-stop-plan');
const { accountOrders, asProducts, stopOf } = require('./siteone-account-orders');
const { siteOneStop, branchIn, storeHours, shortDay, lockStore, endStops } = require('../truck-stops');
const { addDateOnlyDays } = require('../../utils/date-only');
const { etDateString, addETDays } = require('../../utils/datetime-et');
const { htmlToPlainText } = require('../../utils/html-to-plain-text');

const SENDER = 'customersupport@ec.siteone.com';
const LOOK_BACK_DAYS = 30;
const KEPT_DAYS = 7; // "Orders must be picked up within 7", the email says
const READY_IN_MS = 4 * 24 * 60 * 60 * 1000; // the slowest order in a year took a weekend, 2 days 3 hours
const CANCELED = 'SiteOne canceled it';
const OWN_EMAIL_MS = 60 * 60 * 1000; // SiteOne says an order "has been submitted" as it is placed

// The sender of an email is typed text, so one that Gmail could not confirm is not read.
const isAuthentic = (email) => hasAlignedAuth(email.authentication_results, domainFromAddress(email.from_address));
// The shopping cart's own reminder is "ready to go" too, with no order number.
const readyNumber = (subject) => (/\bready to go\b/i.test(subject) && /\border #\s*(M\d{6,12})\b/i.exec(subject)?.[1].toUpperCase()) || null;
const wasSent = (subject) => /\border has been submitted\b/i.test(subject);

/** What SiteOne's order emails say: `ready`, one per order number, oldest first, and when each order was `sent`. */
async function orderEmails(conn, since) {
  const rows = await conn('emails').where({ from_address: SENDER }).where('received_at', '>=', since).orderBy('received_at')
    .select('from_address', 'subject', 'body_text', 'body_html', 'received_at', 'authentication_results');
  const emails = rows.filter(isAuthentic).map((email) => ({ ...email, number: readyNumber(email.subject) }));
  const ready = new Map();
  for (const { number, subject, body_text: text, body_html: html, received_at: at } of emails.filter((email) => email.number)) {
    const had = ready.get(number);
    ready.set(number, {
      number, firstAt: had?.firstAt || at, readyAt: at, part: Boolean(had?.part) || /^part of/i.test(subject), text: [subject, text, htmlToPlainText(html)].join('\n'),
    });
  }
  return { ready: [...ready.values()], sent: emails.filter((email) => wasSent(email.subject)).map((email) => email.received_at) };
}

/** Our own SiteOne orders. One that was received since stays in, so what an email was matched to never changes. */
async function portalOrders(conn, since) {
  const { _internals: { poNumberFor } } = require('./order-dispatch');
  const rows = await conn('vendor_orders as vo').join('product_restock_requests as prr', 'prr.id', 'vo.restock_request_id').join('products_catalog as pc', 'pc.id', 'prr.product_id')
    .where('vo.adapter', 'siteone').where('vo.placed_at', '>=', since).whereRaw("NULLIF(vo.evidence->>'revokedAt', '') IS NULL").orderBy('prr.created_at')
    .select('vo.id', 'vo.placed_at', 'vo.external_order_number', 'vo.request_payload', 'prr.id as request_id', 'prr.metadata', 'prr.product_id', 'prr.requested_quantity', 'prr.unit',
      'pc.inventory_unit', 'pc.container_size', conn.raw("coalesce(nullif(pc.display_name, ''), pc.name) as name"));
  const orders = new Map();
  for (const row of rows) {
    const key = restockMeta(row.request_payload).orderId || row.id; // the lines of one tap are one order
    const order = orders.get(key) || {
      placedAt: row.placed_at, numbers: [poNumberFor(row), row.external_order_number].filter(Boolean),
      branchStoreId: restockMeta(row.metadata).branchStoreId, requestIds: [], products: [],
    };
    order.requestIds.push(row.request_id);
    order.products.push({ productId: String(row.product_id), name: row.name, amountText: orderAmountText(row.requested_quantity, row.unit, row) });
    orders.set(key, order);
  }
  return [...orders.values()];
}

// SiteOne writes some of its numbers with an M in front and some without.
const says = (text, number) => /^[\w-]{6,40}$/.test(number) && new RegExp(`(?<![\\w-])M?${number}(?![\\w-])`, 'i').test(text);

// When the orders placed on siteone.com were sent. SiteOne emails every order as it is sent: these are the times left once each of ours has one.
function sentElsewhere(sent, placed) {
  const left = [...sent];
  for (const { placedAt } of placed) {
    const own = left.findIndex((at) => Math.abs(at - placedAt) <= OWN_EMAIL_MS);
    if (own >= 0) left.splice(own, 1);
  }
  return left;
}

// Ours, when no other order can be out as the email comes: in the days before it, every other one of ours had its own email, and none was
// placed on siteone.com. One of those may have been ready since, but nothing ties its two emails together.
function onlyOneOut({ firstAt }, free, elsewhere) {
  const recent = (at) => at < firstAt && at >= firstAt - READY_IN_MS;
  const ours = free.filter(({ placedAt }) => recent(placedAt));
  return ours.length === 1 && !elsewhere.some(recent) ? ours[0] : null;
}

/** Which of ours each email is about, by its number. The ones it names come first, so no other email is given them. */
function matchOurs(ready, placed, sent) {
  const ours = new Map();
  const elsewhere = sentElsewhere(sent, placed);
  const match = (find) => {
    for (const order of ready.filter(({ number }) => !ours.has(number))) {
      const taken = [...ours.values()];
      const own = find(order, placed.filter((one) => !taken.includes(one)));
      if (own) ours.set(order.number, own);
    }
  };
  match(({ text }, free) => free.find(({ numbers }) => numbers.some((number) => says(text, number))));
  match((order, free) => onlyOneOut(order, free, elsewhere));
  return ours;
}

// The invoices SiteOne sent for these orders, each at its first copy: the billing copy comes hours after the store's, and by then the rest
// of the order can be ready. `173000000-001` is order M173000000's.
async function invoicesFor(conn, orders, since) {
  const digits = orders.map(({ number }) => number.slice(1));
  const emails = await findSiteOneInvoiceEmails(since, conn)
    .where((named) => digits.forEach((number) => named.orWhere('subject', 'like', `%${number}-%`).orWhere('body_html', 'like', `%${number}-%`).orWhere('body_text', 'like', `%${number}-%`)));
  const copies = emails.filter(isAuthentic).flatMap((email) => emailInvoices(email).map(({ number }) => [number, email.received_at]));
  // The oldest is last now, so it is the one kept.
  return [...new Map(copies.reverse())].map(([number, at]) => ({ number: `M${number.split('-')[0]}`, at, why: 'SiteOne sent the invoice' }));
}

/** What ended the wait for each of these, by number: { why, at }; one not in the answer still waits. */
async function endedOrders(conn, orders, since) {
  const pickedUp = (rows) => rows.map((row) => ({ ...row, why: 'It was picked up' }));
  // One after another: they can run inside one transaction.
  const taps = await conn('siteone_pickups').whereIn('order_number', orders.map(({ number }) => number)).select('order_number as number', 'picked_up_at as at');
  const stops = await conn('calendar_reminders').whereIn('stop_key', orders.map(({ stopKey }) => stopKey).filter(Boolean)).where({ status: 'completed' }).select('stop_key as stopKey', 'completed_at as at');
  const ends = [...pickedUp(taps), ...pickedUp(stops), ...await invoicesFor(conn, orders, since)].sort((a, b) => a.at - b.at);
  // Done on a stop is about what the store still kept that day.
  const isFor = (end, { number, stopKey, by }) => (end.stopKey ? end.stopKey === stopKey && etDateString(end.at) <= by : end.number === number);
  const canceled = ({ canceledAt, readyAt }) => canceledAt && { at: new Date(Math.max(canceledAt, readyAt)), why: CANCELED };
  return new Map(orders.map((order) => [order.number, canceled(order) || ends.find((end) => end.at >= order.readyAt && isFor(end, order))]).filter(([, end]) => end));
}

// The last day it is kept, or the last one before it that SiteOne is open.
function lastPickupDay(readyAt) {
  let day = addDateOnlyDays(etDateString(readyAt), KEPT_DAYS);
  while (!storeHours(day)) day = addDateOnlyDays(day, -1);
  return day;
}

/**
 * The orders SiteOne said are ready in the last 30 days, oldest first: { number, readyAt, by, stopKey, branch, requestIds, products,
 * part, ended, endedAt, waiting }. `by`: the last day to pick it up. `ended`: why it no longer waits, or null. `waiting`: still there to collect.
 * `requestIds` and `products`: only of ours, and no products where a `part` is ready, since the email does not say which.
 */
const readyOrders = async (options) => (await siteOneOrders(options)).ready;

/**
 * Our orders the account lists as open that SiteOne has not said are ready: { number, placedOn, pickupOn, stopKey, branch, requestIds,
 * products }, the ones we placed with our own request ids.
 */
const openOrders = async (options) => (await siteOneOrders(options)).open;

/** Both of them, from one read: { ready, open }. */
async function siteOneOrders({ conn = db, now = new Date() } = {}) {
  const since = addETDays(now, -LOOK_BACK_DAYS);
  const [{ ready, sent }, account] = await Promise.all([orderEmails(conn, since), accountOrders(conn, now)]);
  const told = new Set(ready.map(({ number }) => number));
  const open = [...account.values()].filter((order) => order.open && !told.has(order.number));
  if (!ready.length && !open.length) return { ready: [], open: [] };
  const placed = await portalOrders(conn, since);
  return { ready: await readyOnes({ ready, sent, account, placed }, { conn, now, since }), open: openOnes(open, placed) };
}

async function readyOnes({ ready, sent, account, placed }, { conn, now, since }) {
  if (!ready.length) return [];
  const ours = matchOurs(ready.map((order) => ({ ...order, text: [order.text, account.get(order.number)?.poNumber].join('\n') })), placed, sent);
  const orders = ready.map(({ number, readyAt, part, text }) => {
    const { branchStoreId, requestIds = [], products = [] } = ours.get(number) || {};
    const { branchStoreId: listed, items = [], canceledAt = null } = account.get(number) || {};
    const held = products.length ? products : asProducts(items);
    return { number, readyAt, by: lastPickupDay(readyAt), ...siteOneStop(listed || branchIn(text) || branchStoreId), requestIds, products: part ? [] : held, part, canceledAt };
  });
  const ends = await endedOrders(conn, orders, since);
  return orders.map((order) => {
    const { why: ended = null, at: endedAt = null } = ends.get(order.number) || {};
    return { ...order, ended, endedAt, waiting: !ended && order.by >= etDateString(now) };
  });
}

function openOnes(open, placed) {
  const ours = matchOurs(open.map(({ number, poNumber }) => ({ number, text: [number, poNumber].join('\n'), firstAt: 0 })), placed, []);
  return open.map((order) => {
    const { requestIds = [], products = asProducts(order.items) } = ours.get(order.number) || {};
    return { number: order.number, placedOn: order.placedOn, pickupOn: order.pickupOn, ...stopOf(order), requestIds, products };
  });
}

const waitingOrders = async (options) => (await readyOrders(options)).filter(({ waiting }) => waiting);

/** The last day a stop at this store is of use, or null when no order waits there. `number`: the order the stop is for, which has to be one of them. */
async function keptUntil(stopKey, { number, ...options } = {}) {
  const waiting = (await waitingOrders(options)).filter((order) => order.stopKey === stopKey);
  if (number && !waiting.some((order) => order.number === number)) throw stopError('The order is not there any more.');
  return waiting.map(({ by }) => by).sort()[0] || null;
}

// Once nothing waits at a branch, the stop added for it is over, as of when the last order there was collected. Under lockStore. `tapped`:
// by this request, so every stop there came before it. Else one added since is another trip, and stays.
async function endStopsAt(trx, { stopKey, tapped = false, now }) {
  const there = (await readyOrders({ conn: trx, now })).filter((order) => order.stopKey === stopKey);
  // A canceled one is siteone-canceled.js's, which also keeps the stop while another order is still being made there.
  const last = Math.max(0, ...there.filter(({ ended }) => ended !== CANCELED).map(({ endedAt }) => endedAt));
  if (!last || there.some(({ waiting }) => waiting)) return;
  await endStops(trx, { stopKey, now: new Date(last), addedBy: tapped ? null : new Date(last) });
}

/** Someone has the order. SiteOne's invoice for it can be in before the tap. */
async function pickUp({ number, technicianId = null, now = new Date(), conn = db }) {
  return conn.transaction(async (trx) => {
    const order = (await readyOrders({ conn: trx, now })).find((one) => one.number === number);
    if (!order) throw stopError('No such order is ready.', 404);
    const { stopKey, ended } = order;
    await lockStore(trx, stopKey);
    if (!ended) await trx('siteone_pickups').insert({ order_number: number, picked_up_at: now, picked_up_by: technicianId }).onConflict('order_number').merge();
    await endStopsAt(trx, { stopKey, tapped: !ended, now });
    return { number };
  });
}

/** Nobody has to tap for an order its invoice says was collected: the five-minute pass ends the stop added for it. Never throws. */
async function endCollectedStops({ now = new Date(), conn = db } = {}) {
  try {
    const stops = await conn('calendar_reminders').where({ status: 'active' }).where('reminder_date', '>=', etDateString(now)).whereLike('stop_key', 'siteone:%').distinct('stop_key as stopKey');
    for (const { stopKey } of stops) {
      await conn.transaction(async (trx) => {
        await lockStore(trx, stopKey);
        await endStopsAt(trx, { stopKey, now });
      });
    }
  } catch (err) {
    logger.warn(`[siteone-ready] stops for collected orders not ended: ${err.message}`);
  }
}

/**
 * What the carts say of our own orders, by order list line: { state, orderNumber }. Ready while it waits, then Picked up until the
 * invoice brings the products in. Only a part ready, or past its last day: still Ordered. So is every line when the emails are not read.
 */
async function readyLines(options) {
  const orders = await readyOrders(options).catch((err) => {
    logger.warn(`[siteone-ready] the carts say Ordered: ${err.message}`);
    return [];
  });
  const stateOf = ({ ended, waiting, part }) => (!part && ((ended && ended !== CANCELED && 'picked_up') || (waiting && 'ready'))) || 'ordered';
  return new Map(orders.flatMap((order) => order.requestIds.map((id) => [id, { state: stateOf(order), orderNumber: order.number }])));
}

// The office's notice, an entry for attention-bell-kinds.js.
async function loadReady(options) {
  return (await waitingOrders(options)).map(({ number, branch, by }) => ({
    id: number, metadata: {},
    spec: {
      area: 'Inventory', severity: 'needs-you', who: 'person', action: 'pick up the SiteOne order',
      why: `Ready${branch ? ` at ${branch}` : ''} until ${shortDay(by)}.`, link: '/admin/dispatch?tab=truck',
      subject: { type: 'check', id: `siteone-ready:${number}` }, doneWhen: 'order_picked_up',
    },
  }));
}

async function readySettled(conn, numbers) {
  const orders = await readyOrders({ conn });
  return new Map(orders.filter(({ number, ended }) => ended && numbers.includes(number)).map(({ number, ended }) => [number, ended]));
}

const SITEONE_READY_KIND = { prefix: 'siteone-ready:', category: 'inventory', load: () => loadReady(), settled: readySettled };

module.exports = { readyOrders, openOrders, siteOneOrders, waitingOrders, keptUntil, pickUp, endCollectedStops, readyLines, loadReady, SITEONE_READY_KIND };
