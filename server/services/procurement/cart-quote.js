/**
 * procurement/cart-quote.js — the first of the two taps (owner 2026-12-23): the store's own total, read before anything is
 * bought. tech-cart.js writes `metadata.quote` on every line of a tap (state 'asked'); the Mac walks the store's checkout
 * with all of them (siteone-cdp.js quoteOrder, which cannot place an order), empties the store's cart and writes the answer:
 *   'ready'    `totalCents`, what Buy will approve, `inStock`, how many of the lines the store shows enough of, and on each
 *              line `item`, the store's item number and packages that total is for: the order buys those or stops, and
 *              `short` when the store does not show enough of it at the branch (still bought: owner 2026-12-24).
 *              `payCard`: the saved card the walk was going to pay with (siteone-saved-card.js), or null for Pay at Branch
 *   'stopped'  `why`, and `requestId` when it is about one line
 * A quote is good for two hours, and only while its lines, their amounts and the branch are the ones it was asked for.
 */
const { randomUUID } = require('crypto');
const db = require('../../models/db');
const { gateEnvValue, techCartOrdersLive, officeCartOrdersLive } = require('../../config/feature-gates');
const { restockMeta } = require('../inventory-restock-queue');
const { SOURCE_TECH_CART } = require('./live-restock-request');
const { isOtherBranch, branchLabel } = require('./siteone-branches');
const { whyWords, needsHand, tellStopped } = require('./cart-stop');

const QUOTE_MS = 2 * 3600 * 1000;
const quoteOf = (row) => restockMeta(row.metadata).quote || null;

/** What a tap writes on each of its lines: the same quote, with that line's own amount. */
function askedQuote(rows, { vendorId, branchStoreId = null, now = new Date() }) {
  const quote = { id: randomUUID(), count: rows.length, at: now.toISOString(), state: 'asked', vendorId, branchStoreId };
  return (row) => ({ ...quote, quantity: Number(row.requested_quantity) });
}

/** The one quote that covers exactly these rows as they are now, or null. */
function liveQuote(rows, now = new Date()) {
  const quote = rows.length ? quoteOf(rows[0]) : null;
  if (!quote || quote.count !== rows.length || now.getTime() - new Date(quote.at).getTime() > QUOTE_MS) return null;
  return rows.every((row) => quoteOf(row)?.id === quote.id && quoteOf(row).state === quote.state && quoteOf(row).quantity === Number(row.requested_quantity)) ? quote : null;
}

/** Quotes the Mac has not answered yet, oldest first: `{ quote, rows }`. */
async function waitingQuotes(conn, now = new Date()) {
  const rows = await conn('product_restock_requests').where({ status: 'open' }).whereRaw("metadata->'quote'->>'state' = 'asked'")
    .orderByRaw("metadata->'quote'->>'at', id").select('id', 'product_id', 'source', 'requested_quantity', 'unit', 'metadata');
  const ids = [...new Set(rows.map((row) => quoteOf(row).id))];
  return ids.map((id) => rows.filter((row) => quoteOf(row).id === id)).map((own) => ({ quote: liveQuote(own, now), rows: own })).filter(({ quote }) => quote);
}

// Item number and packages of each line, the way the order itself reads them (order-dispatch.js insertClaim).
async function storeLines(conn, adapter, { quote, rows }) {
  const { vendorPricingFor } = require('./auto-reorder');
  const { vendorOrderQuantity } = require('./order-dispatch');
  const lines = [];
  for (const row of rows) {
    const pricing = await vendorPricingFor(conn, row.product_id, quote.vendorId);
    const order = pricing?.vendor_sku ? vendorOrderQuantity({ adapter, request: row, pricing }) : { error: 'no_sku' };
    if (order.error) return { why: order.error, requestId: row.id };
    lines.push({ requestId: row.id, vendorSku: pricing.vendor_sku, quantity: order.quantity });
  }
  return { lines };
}

// The switches that could have been turned off since the tap: the cart's own, and automatic ordering at this store.
function switchedOff(rows) {
  const cartLive = rows.some((row) => row.source === SOURCE_TECH_CART) ? techCartOrdersLive() : officeCartOrdersLive();
  return !cartLive || !gateEnvValue('GATE_AUTO_ORDER') || !gateEnvValue('GATE_AUTO_ORDER_SITEONE');
}

async function askStore(conn, adapter, waiting) {
  if (switchedOff(waiting.rows)) return { state: 'stopped', why: 'vendor_gated' };
  const { lines, ...stopped } = await storeLines(conn, adapter, waiting);
  if (!lines) return { state: 'stopped', ...stopped };
  try {
    const items = lines.map(({ vendorSku, quantity }) => ({ vendorSku, quantity }));
    const { totalCents, inStock = null, short = [], payCard = null, evidence = {} } = await adapter.quoteOrder({ lines: items, beforeSubmit: async () => ({ ok: true }) });
    if (evidence.cart_left_for_owner) return { state: 'stopped', why: 'cart_not_empty' }; // the order would find it and stop
    return { state: 'ready', totalCents, inStock, payCard, items: new Map(lines.map(({ requestId, vendorSku }, i) => [requestId, { item: items[i], short: short.includes(vendorSku) }])) };
  } catch (err) {
    if (err.cartNotEmpty) return { state: 'stopped', why: 'cart_not_empty' }; // never emptied for someone: a person looks
    if (err.runLevel) throw err; // Chrome closed or signed out: still asked, and tried again
    return { state: 'stopped', why: err.refuse || 'store_page', requestId: lines.find((line) => line.vendorSku === err.vendorSku)?.requestId || null };
  }
}

/** The Mac's pass at one branch. An answer lands only on a quote that still waits for it. */
async function runQuotes({ conn = db, adapter, env = process.env, now = () => new Date() }) {
  const answers = [];
  for (const waiting of await waitingQuotes(conn, now())) {
    if (isOtherBranch(waiting.quote.branchStoreId, env)) continue;
    const { items = new Map(), ...answer } = await askStore(conn, adapter, waiting);
    const branchStoreId = waiting.quote.branchStoreId || env.SITEONE_APPROVED_STORE_ID || null; // where this total is good
    await conn.transaction(async (trx) => { // all lines or none: half an answer could never be asked again
      for (const { id } of waiting.rows) {
        await trx('product_restock_requests').where({ id, status: 'open' })
          .whereRaw("metadata->'quote'->>'id' = ? and metadata->'quote'->>'state' = 'asked'", [waiting.quote.id])
          .update({ metadata: trx.raw("metadata || jsonb_build_object('quote', (metadata->'quote') || ?::jsonb)", [JSON.stringify({ ...answer, branchStoreId, ...items.get(id) })]) });
      }
      // By request only: a person has to call the branch, so it does not wait for someone to open the cart (owner 2026-12-24).
      if (answer.why === 'by_request' && liveQuote(await trx('product_restock_requests').whereIn('id', waiting.rows.map(({ id }) => id)).where({ status: 'open' }).select('requested_quantity', 'metadata'), now())?.id === waiting.quote.id) await tellStopped(trx, { orderId: waiting.quote.id, rows: waiting.rows, vendorId: waiting.quote.vendorId, stop: answer });
    });
    answers.push({ quoteId: waiting.quote.id, ...answer });
  }
  return answers;
}

/** What the office's cart shows for these lines: `{ id, state, count, totalCents, payCard, inStock, short, branchId, branch, why, name }`, or null when there is nothing to show. `byHand`: a new Order cannot fix it. */
function quoteView(rows, { names, blocked = () => null, now = new Date() }) {
  const quote = liveQuote(rows, now);
  const stop = quote?.state === 'stopped' ? quote : rows.map((row) => restockMeta(row.metadata).stop).find(Boolean);
  const about = stop && (!stop.requestId || names.has(stop.requestId)) ? { why: whyWords(stop.why), name: names.get(stop.requestId) || null } : { why: null, name: null };
  if (!quote) return about.why ? { id: null, state: 'stopped', byHand: needsHand({ state: 'stopped', why: stop.why }), ...about } : null;
  const { id, state, count, totalCents = null, payCard, inStock = null, branchStoreId: branchId } = quote;
  const over = state === 'ready' ? blocked(totalCents) : null;
  const short = rows.filter((row) => restockMeta(row.metadata).quote.short).map((row) => names.get(row.id));
  return { id, state, count, totalCents, payCard, inStock, short, branchId, branch: branchLabel(branchId), byHand: needsHand(quote), ...about, ...(over ? { state: 'blocked', why: whyWords(over), name: null, byHand: true } : {}) };
}

module.exports = { askedQuote, liveQuote, waitingQuotes, runQuotes, quoteView };
