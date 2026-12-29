/**
 * procurement/tech-auto-buy.js — a technician who buys on their own (owner 2026-12-26: "give matt full autorization to
 * prucahse"): one tap, no office tap, inside the limits.
 *
 * The setting is technicians.can_buy_supplies_at, empty for everyone until the owner login turns it on in the Team tab, with
 * who did in can_buy_supplies_by. On, a tap on Order with nothing to ask the office about (tech-cart.js orderCart) leaves
 * `cart.auto = { test, by, since }` on its lines and asks the store for its total. settleTechBuys() then gives the office's
 * own Buy (buyQuote) at exactly that total, marked `bySetting`; anything it refuses goes to the office with the reason.
 * `auto` is gone after either, and a stopped order comes back without it, so one tap is approved here at most once. `since`
 * is when the setting was turned on: off and on again, an order from before is not bought.
 *
 * Quick orders (quick-order.js) are decided here too. Runs after each run of the order Mac, and every 15 minutes on the server for when the Mac died.
 */
const db = require('../../models/db');
const logger = require('../logger');
const { restockMeta } = require('../inventory-restock-queue');
const { SOURCE_TECH_CART } = require('./live-restock-request');
const { liveQuote } = require('./cart-quote');
const { closeStoppedAlerts } = require('./cart-stop');
const { branchLabel } = require('./siteone-branches');

const cartOf = (row) => restockMeta(row.metadata).cart || {};
const onTheirOwn = (query) => query.whereRaw("prr.metadata->'cart'->'auto' IS NOT NULL");
const autoLines = (conn) => onTheirOwn(conn('product_restock_requests as prr').where({ 'prr.status': 'open', 'prr.source': SOURCE_TECH_CART }));
const together = (rows, keyOf) => [...new Set(rows.map(keyOf))].map((key) => rows.filter((row) => keyOf(row) === key));

/**
 * Who lets this technician buy without the office, and since when; null when it was never turned on, was turned off, or they
 * are no longer on staff. With `since`, only that same permission counts, not one given again later.
 */
async function buyingAllowedBy(conn, techId, since = null) {
  const tech = await conn('technicians').where({ id: techId, active: true }).whereNotNull('can_buy_supplies_by').first('can_buy_supplies_by as by', 'can_buy_supplies_at as at');
  const now = tech?.at ? { by: tech.by, since: tech.at.toISOString() } : null;
  return since && now?.since !== since ? null : now;
}

/** Why a technician's own order may not be bought without the office now, or null. `rows`: its requests, one technician's. */
// What an invoice already brought in is not bought with nobody looking.
async function cameInStop(conn, ids) {
  const here = await conn('product_restock_requests').whereIn('id', ids).whereRaw("metadata->'cameIn'->>'enough' = 'true'").first('id');
  return here ? 'came_in' : null;
}

async function aloneStop(conn, rows, since) {
  if (!(await buyingAllowedBy(conn, rows[0].created_by, since))) return 'buying_off';
  // Nobody looks again, so a product taken off the technicians' list since the tap, or already here, is the office's to decide.
  const hidden = await conn('products_catalog').whereIn('id', rows.map((row) => row.product_id)).whereRaw('(tech_selectable IS NOT TRUE OR active IS FALSE)').first('id');
  if (hidden) return 'not_for_techs';
  return cameInStop(conn, rows.map((row) => row.id));
}

/** The taps still to be decided here: the store answered, or will not any more (`quote` null). `{ rows, quote }` each. */
async function answeredTaps(conn, now = new Date()) {
  const rows = await autoLines(conn).orderBy('prr.id').select('prr.*');
  return together(rows, (row) => restockMeta(row.metadata).quote?.id)
    .map((own) => ({ rows: own, quote: liveQuote(own, now) }))
    .filter(({ quote }) => quote?.state !== 'asked');
}

// Null when it was bought, else why the office has to look at it.
async function buyOrWhy({ rows, quote }, now) {
  if (!quote) return 'approval_expired';
  if (quote.state === 'stopped') return quote.why;
  if (cartOf(rows[0]).auto.test !== require('./cart-order-dispatch').isTestRun(process.env)) return 'switch_changed'; // tapped in a test, or for real
  if (await require('./tech-cart').macTrouble(now) === 'offline') return 'mac_offline'; // nobody would place it
  try {
    await require('./tech-cart').buyQuote({ quoteId: quote.id, totalCents: quote.totalCents, payCard: quote.payCard, bySetting: true, now });
    return null;
  } catch (err) {
    if (!err.isOperational) throw err; // still `auto`: tried again
    return err.code;
  }
}

// From here on it is an ordinary Ask. Lines the office decided meanwhile are left alone.
async function handToOffice({ rows, quote }, why, now) {
  const ids = rows.map((row) => row.id);
  const lines = await require('./order-cart').readCartLines(db('product_restock_requests as prr').whereIn('prr.id', ids), { now });
  await db.transaction(async (trx) => {
    const held = await autoLines(trx).whereIn('prr.id', ids).orderBy('prr.id').forUpdate().select('prr.*');
    for (const row of held) {
      const { auto: _used, ...cart } = cartOf(row);
      await trx('product_restock_requests').where({ id: row.id }).update({ metadata: JSON.stringify({ ...restockMeta(row.metadata), cart: { ...cart, why } }), updated_at: new Date() });
    }
    const left = new Set(held.map((row) => row.id));
    // "By request only" already has its own alert (cart-quote.js).
    if (held.length && why !== 'by_request') await require('./tech-cart').tellOffice(trx, { lines: lines.filter((line) => left.has(line.requestId)), techName: held[0].created_by_name, why, cents: quote?.totalCents });
  });
}

/** Every order bought this way is told to the office once it is placed: who, what, the total and the branch. */
async function tellBought(trx, rows) {
  const { raiseAdminAlert, cutAtWord, MAX_HEADLINE_CHARS, MAX_WHY_CHARS } = require('../admin-alert-compose');
  const [{ created_by_name: name, vendor, metadata }] = rows;
  const { branchStoreId, cart: { order } } = restockMeta(metadata);
  const key = `tech-bought:${order.id}`;
  const who = String(name || '').trim().split(/\s+/)[0] || 'A tech';
  const dollars = `$${(rows.reduce((sum, row) => sum + row.amount_cents, 0) / 100).toFixed(2)}`;
  const at = branchLabel(branchStoreId);
  const row = await raiseAdminAlert('alert', {
    area: 'Inventory', action: cutAtWord(`${who} bought ${rows.length === 1 ? rows[0].product : `${rows.length} products`}`, MAX_HEADLINE_CHARS - 'Inventory — '.length),
    why: cutAtWord(`${dollars} from ${vendor}${at ? `, for pickup at ${at}` : ''}.`, MAX_WHY_CHARS), severity: 'needs-you', who: 'person',
    subject: { type: 'check', id: key }, link: '/admin/schedule?cart=1', doneWhen: 'restock_request_closed',
  }, { bell: true, dedupeKey: key, trx, detail: rows.map((line) => line.product).join('\n'), metadata: { dedupeKey: key, restockRequestIds: rows.map((line) => line.id) } });
  if (!row) throw new Error(`the alert about order ${order.id} was not saved`);
  const ids = rows.map((line) => line.id);
  await closeStoppedAlerts(trx, ids); // told late, after everything already came in
  await trx('product_restock_requests').whereIn('id', ids).update({ metadata: trx.raw("jsonb_set(metadata, '{cart,told}', 'true')") });
}
const untold = (conn) => conn('product_restock_requests as prr').join('vendor_orders as vo', 'vo.restock_request_id', 'prr.id')
  .where('vo.status', 'placed').whereRaw("prr.metadata->'cart'->'bySetting' IS NOT NULL AND prr.metadata->'cart'->'told' IS NULL");
const untoldOrders = async () => [...new Set((await untold(db).select('prr.metadata')).map((row) => cartOf(row).order.id))];
const tellOrder = (orderId) => db.transaction(async (trx) => {
  const rows = await untold(trx).whereRaw("prr.metadata->'cart'->'order'->>'id' = ?", [orderId])
    .join('products_catalog as pc', 'pc.id', 'prr.product_id').join('vendors as v', 'v.id', 'vo.vendor_id')
    .orderBy('prr.id').forUpdate('prr').select('prr.id', 'prr.metadata', 'prr.created_by_name', 'vo.amount_cents', 'v.name as vendor', trx.raw("coalesce(nullif(pc.display_name, ''), pc.name) as product"));
  if (rows.length) await tellBought(trx, rows);
});
async function decideTap(tap, now) {
  const why = await buyOrWhy(tap, now);
  if (why) await handToOffice(tap, why, now);
}

/** Decides every answered tap and quick order, then tells the office what was bought. One that fails holds up no other, and is tried again. */
async function settleTechBuys({ now = new Date() } = {}) {
  const failed = [];
  const attempt = async (work) => { try { await work(); } catch (err) { failed.push(err.message); } };
  for (const tap of await answeredTaps(db, now)) await attempt(() => decideTap(tap, now));
  const { answeredQuickOrders, settleQuickOrder } = require('./quick-order');
  for (const tap of await answeredQuickOrders(db, now)) await attempt(() => settleQuickOrder(tap, now));
  for (const orderId of await untoldOrders()) await attempt(() => tellOrder(orderId));
  if (!failed.length) return;
  logger.error(`[tech-auto-buy] not settled, tried again next time: ${failed.join('; ')}`);
  throw new Error(`technician orders not settled: ${failed.join('; ')}`);
}

module.exports = { buyingAllowedBy, aloneStop, cameInStop, onTheirOwn, answeredTaps, settleTechBuys };
