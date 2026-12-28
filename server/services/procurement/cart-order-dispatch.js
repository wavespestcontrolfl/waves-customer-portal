/**
 * procurement/cart-order-dispatch.js — buys what one cart tap sent as ONE store order (owner 2026-12-23).
 *
 * tech-cart.js gives the lines of a tap one `cart.order` ({ id, count }) and keeps where each came from in `cart.before`.
 * Here they are claimed together, bought together and settled together, on the same ledger, caps and adapters as every
 * other order (order-dispatch.js):
 *   - all lines are claimed in one transaction or none is; a line taken off or changed since the tap stops the order;
 *   - each line keeps its own ledger row, with its share of the store's total; the rows share `orderId` and one PO number;
 *   - the limits, for one order and for the week, are checked once, on the whole total, and it may not be more than the lines
 *     were approved for. The month limit is for automatic orders only;
 *   - approved by a technician's own setting (tech-auto-buy.js), it is bought only while that setting is on, asked again
 *     right before the click;
 *   - the check right before the click stamps `armedAt` on every row. A row with that stamp is given back only when the
 *     adapter says it did not click. Anything else is an order the store may have: every line says check with the store,
 *     and nothing is ever tried again;
 *   - stopped before the click, the lines go back to the cart they came from with `metadata.stop`, and one alert says why
 *     (cart-stop.js). When the total went up, the store is asked for the new one at once (cart-quote.js), for a fresh tap.
 */
const { randomUUID } = require('crypto');
const db = require('../../models/db');
const logger = require('../logger');
const { gateEnvValue } = require('../../config/feature-gates');
const { restockMeta } = require('../inventory-restock-queue');
const { isOtherBranch } = require('./siteone-branches');
const { savedCard } = require('./siteone-saved-card');
const { tellStopped } = require('./cart-stop');
const { askedQuote } = require('./cart-quote');
const { aloneStop, cameInStop } = require('./tech-auto-buy');
const dispatch = require('./order-dispatch');

const { SOURCE_CART_ORDER, CART_APPROVAL_MS } = dispatch;
const FINAL_CHECK = 'final claim check'; // the adapter's last question before it clicks (siteone-cdp.js bindToClick)
const LEAVE = new Set(['out_of_scope', 'adapter_unconfigured', 'adapter_down', 'already_claimed']); // another run's, or none of the order's doing

/** What tech-cart.js puts on the lines of one tap. */
const newOrder = (lines) => ({ id: randomUUID(), count: lines.length });

/** `total` split over `weights` in whole cents: the parts always add up to it. */
function shareOut(total, weights) {
  const whole = weights.reduce((sum, weight) => sum + weight, 0);
  const upTo = (n) => Math.round((total * weights.slice(0, n).reduce((sum, weight) => sum + weight, 0)) / whole);
  return weights.map((_, i) => upTo(i + 1) - upTo(i));
}

// Fail closed, like the adapters: only an exact 'false' buys. Kept on every approval, because one given for a test never buys.
const isTestRun = (env) => env.SITEONE_BOT_DRY_RUN !== 'false';
const cartOf = (request) => restockMeta(request.metadata).cart || {};
// One tap is one technician's, so the first line speaks for all.
async function settingStop(conn, requests) {
  const { bySetting, quick } = cartOf(requests[0]);
  if (bySetting) return aloneStop(conn, requests, bySetting.since);
  return quick ? cameInStop(conn, requests.map((request) => request.id)) : null; // the office's quick order (quick-order.js)
}
// Approvals say `test`. The ones from before the weekly limit said `testRun`, which is all a Mac still on that code looks for:
// it hands a new approval back and never buys without asking about the week and the setting.
const approvedAsTest = (cart) => cart.test ?? cart.testRun;

/** The limits every cart order keeps, on its whole total: one order's and the week's. Null, or a refusal. To spend, call it under the caps lock. */
async function limitRefusal(conn, { cents, now, excludeId = null, env = process.env }) {
  const { perOrder } = dispatch.caps(env);
  if (perOrder == null) return { ok: false, reason: 'caps_unconfigured', message: 'AUTO_ORDER_MAX_PER_ORDER_CENTS must be set' };
  if (!(cents > 0)) return { ok: false, reason: 'no_binding_total', message: 'No total to approve' };
  if (cents > perOrder) return { ok: false, reason: 'over_per_order_cap', message: 'The total is over the limit for one order' };
  return dispatch.weeklyCapRefusal(conn, { cents, now, excludeId, env });
}
const orderRows = (conn, orderId) => conn('product_restock_requests').where({ status: 'open', source: SOURCE_CART_ORDER })
  .whereRaw("metadata->'cart'->'order'->>'id' = ?", [orderId]);

/** Orders nobody has claimed, oldest tap first: `{ id, at, branchStoreId }`. Every line has `cart.order`: the cart gates were never on before it (production checked 2026-12-23: no cart_order rows). */
async function waitingOrders(conn) {
  const rows = await conn('product_restock_requests as prr').where({ 'prr.status': 'open', 'prr.source': SOURCE_CART_ORDER })
    .whereNotExists(conn('vendor_orders as vo').whereRaw('vo.restock_request_id = prr.id').select(conn.raw('1')))
    .orderBy('prr.updated_at').select('prr.metadata');
  const orders = new Map();
  for (const row of rows) {
    const { cart, branchStoreId } = restockMeta(row.metadata);
    if (cart?.order) orders.set(cart.order.id, { id: cart.order.id, at: new Date(cart.at), branchStoreId });
  }
  return [...orders.values()];
}

/**
 * The lines go back where they came from, with why. `lines`: this run's claims, removed in the same transaction. A claim that
 * is no longer all ours, or is armed when the adapter did not say it never clicked, is left for stale recovery instead. A
 * line another run has claimed by now keeps the whole order where it is.
 */
async function returnToCart(conn, orderId, stop, { lines = [], ...claims } = {}) {
  const left = await conn.transaction(async (trx) => {
    await releaseClaims(trx, lines, claims);
    const rows = await orderRows(trx, orderId).orderBy('id').forUpdate();
    if (await trx('vendor_orders').whereIn('restock_request_id', rows.map((row) => row.id)).first('id')) return true;
    const { vendorId, branchStoreId } = restockMeta(rows[0]?.metadata);
    const again = stop.why === 'over_approved' ? askedQuote(rows, { vendorId, branchStoreId }) : null;
    for (const row of rows) {
      const { cart, ...rest } = restockMeta(row.metadata);
      const { source, cart: was } = cart.before;
      await trx('product_restock_requests').where({ id: row.id })
        .update({ source, metadata: JSON.stringify({ ...rest, ...(was ? { cart: was } : {}), ...(again ? { quote: again(row) } : {}), stop: { ...stop, at: new Date().toISOString() } }), updated_at: new Date() });
    }
    if (rows.length) await tellStopped(trx, { orderId, rows, vendorId, stop });
    return false;
  });
  if (left) return { orderId, skipped: 'already_claimed' };
  logger.info(`[cart-order] ${orderId} went back to the cart: ${stop.why}`);
  return { orderId, status: 'returned', reason: stop.why };
}

async function releaseClaims(trx, lines, { notClicked = false, staleBefore = null } = {}) {
  if (!lines.length) return;
  const rows = trx('vendor_orders').whereIn('id', lines.map(({ ledger }) => ledger.id)).where({ status: 'placing' });
  if (!notClicked) rows.whereRaw("evidence->>'armedAt' IS NULL");
  if (staleBefore) rows.where('updated_at', '<', staleBefore);
  if (await rows.delete() !== lines.length) throw new Error('the claims of this order are no longer all unsent; nothing was released');
}

/**
 * Orders whose run died before the last check: no line is armed, so the store has nothing. The lines go back to the cart. An
 * order with an armed line stays for recoverStalePlacing, which marks every line check with the store.
 */
async function returnDeadOrders({ conn = db, staleBefore }) {
  const rows = await conn('vendor_orders').where({ status: 'placing' }).whereRaw("request_payload->>'orderId' IS NOT NULL").select('id', 'updated_at', 'evidence', 'request_payload');
  const orderOf = (row) => restockMeta(row.request_payload).orderId;
  const results = [];
  for (const orderId of new Set(rows.map(orderOf))) {
    const own = rows.filter((row) => orderOf(row) === orderId);
    if (own.some((row) => new Date(row.updated_at) >= staleBefore || restockMeta(row.evidence).armedAt)) continue;
    try { results.push(await returnToCart(conn, orderId, { why: 'run_died' }, { lines: own.map((ledger) => ({ ledger })), staleBefore })); }
    catch (err) { // or it came back to life meanwhile
      logger.error(`[cart-order] ${orderId} not returned: ${err.message}`);
      results.push({ orderId, unreturned: true });
    }
  }
  return results;
}

const stopped = (why, extra = {}) => Object.assign(new Error(why), { stop: { why, ...extra } });

// Why what was approved no longer stands, or null.
async function approvalStop(trx, requests, env) {
  const carts = requests.map(cartOf);
  if (carts.length !== carts[0].order.count) return 'cart_changed';
  // Approved for a test or for real, and for one way to pay: never bought as another. An approval that names no card was shown Pay at Branch.
  if (carts.some((cart) => approvedAsTest(cart) !== isTestRun(env) || (cart.payCard || null) !== savedCard(env))) return 'switch_changed';
  return settingStop(trx, requests);
}

/** Every line of the order claimed, or none: throws `stop` (why) or `leave` for the caller, and the transaction rolls back. */
async function claimOrder(trx, orderId, { registry, env, now, onlyAdapters }) {
  const ids = (await orderRows(trx, orderId).select('id', 'product_id'));
  // The lock order of one claim, taken for all lines first: prices, ledger rows, requests, then (in claimRequest) vendor, products.
  for (const productId of [...new Set(ids.map((row) => row.product_id))].sort()) await require('./auto-reorder').lockProductPricing(trx, productId);
  const requests = await orderRows(trx, orderId).orderBy('id').forUpdate();
  if (!requests.length) throw Object.assign(new Error('nothing to order'), { leave: true });
  const off = await approvalStop(trx, requests, env);
  if (off) throw stopped(off);
  const lines = [];
  for (const request of requests) {
    const claim = await dispatch.claimRequest(trx, { requestId: request.id, registry, now, onlyAdapters, env, cartOrder: true });
    if (LEAVE.has(claim.skipped)) throw Object.assign(new Error(claim.skipped), { leave: true });
    if (claim.skipped) throw stopped(claim.skipped, claim.skipped === 'vendor_gated' ? {} : { requestId: request.id }); // the switch is about the store, not one product
    if (!claim.pricing?.vendor_sku) throw stopped('no_sku', { requestId: request.id });
    if (claim.order.error) throw stopped(claim.order.error, { requestId: request.id });
    // The total was read for this item number and this many packages (cart-quote.js). Our own price list may say another by now.
    const { item } = cartOf(request);
    if (claim.pricing.vendor_sku !== item?.vendorSku || claim.order.quantity !== item.quantity) throw stopped('item_changed', { requestId: request.id });
    lines.push(claim);
  }
  const poNumber = `WAVES-${orderId.replace(/-/g, '').slice(0, 8).toUpperCase()}`;
  await trx('vendor_orders').whereIn('id', lines.map(({ ledger }) => ledger.id))
    .update({ request_payload: trx.raw('request_payload || ?::jsonb', [JSON.stringify({ orderId, poNumber })]) });
  return { orderId, poNumber, lines };
}

const tooOld = (at, now) => now.getTime() - new Date(at).getTime() > CART_APPROVAL_MS;
const lockCaps = (trx) => trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [dispatch.CAPS_LOCK_KEY]);
const sharesOf = ({ lines }, cents) => shareOut(cents, lines.map(({ request }) => cartOf(request).cents));

/** Why this total cannot be spent now, or null. Under the caps lock, with the order's rows held. */
async function reserveRefusal(trx, { lines }, cents, { env, now }) {
  const requests = lines.map(({ request }) => request);
  const ids = lines.map(({ ledger }) => ledger.id);
  const over = await limitRefusal(trx, { cents, now, excludeId: ids, env });
  if (over) return over;
  // `approved` is the store's own total, read minutes before and approved to the cent: a price on file that is out of date
  // (siteone-cdp.js checkPriceJump) must not stop it.
  const approved = requests.reduce((sum, request) => sum + (Number(cartOf(request).maxCents) || 0), 0);
  if (cents > approved) return { ok: false, reason: 'over_approved', message: 'The total is more than was approved' };
  if (requests.some((request) => tooOld(cartOf(request).at, now))) return { ok: false, reason: 'approval_expired', message: 'The approval is more than two hours old' };
  const held = await trx('vendor_orders').whereIn('id', ids).where({ status: 'placing' }).orderBy('id').forUpdate().select('id');
  if (held.length !== ids.length) return { ok: false, reason: 'claim_lost', message: 'Another run settled this order' };
  // Last, after every wait for a lock. Turned off later than this check, the click that follows it still goes out, as it does
  // for the gates and the limits.
  const off = await settingStop(trx, requests);
  return off && { ok: false, reason: off, message: 'This may not be bought with nobody looking' };
}

/** The whole total checked, and each line's share written on its row, in one transaction. */
async function reserveOrder(conn, order, cents, { env, arm, clock }) {
  return conn.transaction(async (trx) => {
    await lockCaps(trx);
    const now = clock(); // after the wait for the lock
    const refused = await reserveRefusal(trx, order, cents, { env, now });
    if (refused) return refused;
    const shares = sharesOf(order, cents);
    for (const [i, { ledger: { id } }] of order.lines.entries()) {
      await trx('vendor_orders').where({ id }).update({
        amount_cents: shares[i], created_at: now, updated_at: now,
        ...(arm ? { evidence: trx.raw("COALESCE(evidence, '{}'::jsonb) || ?::jsonb", [JSON.stringify({ armedAt: now.toISOString() })]) } : {}),
      });
    }
    return { ok: true };
  });
}

// After the click the money is written down whatever the month limit says, or when there is none: it is not a cart order's.
const settleCaps = (env) => ({ ...dispatch.caps(env), monthly: Infinity });

// Every line keeps its own alert: each one is received or canceled on its own, and settling one must not hide the others.
const contexts = ({ lines }, { notify }) => lines.map(({ ledger, request, product, vendor, adapterKey }) => ({ ledger, request, product, vendor, adapterKey, notify }));

const outcomeOf = (order, results, extra = {}) => {
  const worst = results.find((result) => result.status === 'unrecorded') || results.find((result) => result.status !== 'placed') || results[0];
  return { ...worst, orderId: order.orderId, bellsPending: results.filter((result) => result.bellPending).map((result) => result.ledgerId), ...extra };
};

/** The click went out and nobody knows if the store took it: every line says so, and none is ever tried again. */
async function settleUnknown(conn, order, err, { notify, env, cents }) {
  // A confirmation page with another total than the review page: that one is what the store charges.
  const shares = sharesOf(order, Number.isInteger(err.cents) && err.cents > 0 ? err.cents : cents);
  await conn.transaction(async (trx) => { // counted in full before the lines are settled one by one
    await lockCaps(trx);
    for (const [i, { ledger }] of order.lines.entries()) await trx('vendor_orders').where({ id: ledger.id, status: 'placing' }).update({ amount_cents: shares[i] });
  }).catch((dbErr) => logger.error(`[cart-order] ${order.orderId} total not updated: ${dbErr.message}`));
  const results = [];
  for (const [i, ctx] of contexts(order, { notify }).entries()) {
    const own = Object.assign(new Error(err.message), { ...err, cents: shares[i] });
    const args = { ctx, vendor: ctx.vendor, quoteCents: shares[i], historyCents: null, orderCaps: settleCaps(env), env };
    results.push(await dispatch.parkAmbiguousSubmit(conn, own, args).catch((parkErr) => dispatch.settleAfterError(conn, parkErr, { ...args, submitted: true, placed: null })));
  }
  return outcomeOf(order, results);
}

/** Bought: every line gets the store's one number and its share of the total, all in one transaction. */
async function recordOrder(conn, order, placed, { notify, env, cents }) {
  const finalCents = Number.isInteger(placed.amountCents) && placed.amountCents > 0 ? placed.amountCents : cents;
  const shares = sharesOf(order, finalCents);
  const all = contexts(order, { notify });
  const line = (i) => ({ ctx: all[i], placed: { ...placed, amountCents: shares[i] }, finalCents: shares[i], quoteCents: shares[i] });
  let results = [];
  try {
    await conn.transaction(async (trx) => { for (const i of all.keys()) results.push(await dispatch.recordPlaced(trx, line(i))); });
  } catch (err) {
    results = [];
    for (const i of all.keys()) results.push(await dispatch.settleAfterError(conn, err, { ...line(i), vendor: all[i].vendor, submitted: true, orderCaps: settleCaps(env), env }));
  }
  return outcomeOf(order, results, { externalOrderNumber: placed.externalOrderNumber || null, amountCents: finalCents });
}

async function placeOrder(conn, order, { adapter, adapterKey, notify, env, clock }) {
  const { orderId, poNumber, lines } = order;
  let cents = null; // the last total that was allowed
  let armed = false;
  const beforeSubmit = async (total, what) => {
    const arm = what === FINAL_CHECK;
    armed = armed || arm; // from here on, only the adapter's word says it did not click
    const verdict = await reserveOrder(conn, order, total, { env, arm, clock });
    if (verdict.ok) cents = total;
    return verdict;
  };
  const stopHeartbeat = dispatch.startClaimHeartbeat(conn, lines.map(({ ledger }) => ledger.id));
  let placed;
  try {
    placed = await adapter.place({ lines: lines.map(({ pricing, order: { quantity } }) => ({ vendorSku: pricing.vendor_sku, quantity })), poNumber, beforeSubmit });
  } catch (err) {
    const notClicked = err.clicked === false;
    if (err.ambiguous || (armed && !notClicked)) return await settleUnknown(conn, order, err, { notify, env, cents });
    if (err.runLevel) {
      // A switch changed during the walk: this tap was for the old settings (a test run, another limit), so it is asked again.
      if (err.switchChanged) await returnToCart(conn, orderId, { why: 'switch_changed' }, { lines, notClicked });
      else await conn.transaction((trx) => releaseClaims(trx, lines, { notClicked }));
      throw Object.assign(err, { adapterKey });
    }
    const about = lines.find(({ pricing }) => pricing.vendor_sku === err.vendorSku);
    return await returnToCart(conn, orderId, { why: err.refuse || 'store_page', ...(about ? { requestId: about.request.id } : {}), ...(err.cents ? { cents: err.cents } : {}) }, { lines, notClicked });
  } finally { stopHeartbeat(); }
  if (placed.dryRun) return returnToCart(conn, orderId, { why: 'dry_run', cents: placed.amountCents }, { lines });
  return recordOrder(conn, order, placed, { notify, env, cents });
}

async function buyOrder(conn, orderId, { registry, notify, env, clock, onlyAdapters }) {
  let order;
  try {
    order = await conn.transaction((trx) => claimOrder(trx, orderId, { registry, env, now: clock(), onlyAdapters }));
  } catch (err) {
    if (err.leave) return { orderId, skipped: err.message };
    if (err.stop) return returnToCart(conn, orderId, err.stop);
    throw err;
  }
  const { adapterKey } = order.lines[0];
  return placeOrder(conn, order, { adapter: registry[adapterKey], adapterKey, notify, env, clock });
}

/**
 * Every waiting order this run may buy. An approval older than CART_APPROVAL_MS goes back to the cart in any run, the
 * server's too, so a tap is never bought hours later because a Mac came back. `clock`: read again for every order and at the
 * click, because each walk takes minutes.
 */
async function dispatchCartOrders({ conn = db, registry, notify = null, env = process.env, clock = () => new Date(), onlyAdapters = null }) {
  const results = [];
  for (const { id, at, branchStoreId } of await waitingOrders(conn)) {
    if (tooOld(at, clock())) { results.push(await returnToCart(conn, id, { why: 'approval_expired' })); continue; }
    if (!onlyAdapters || isOtherBranch(branchStoreId, env)) continue;
    if (!gateEnvValue(dispatch.AUTO_ORDER_GATE)) { results.push(await returnToCart(conn, id, { why: 'vendor_gated' })); continue; }
    results.push(await buyOrder(conn, id, { registry, notify, env, clock, onlyAdapters }));
  }
  return results;
}

module.exports = { newOrder, isTestRun, limitRefusal, shareOut, waitingOrders, dispatchCartOrders, returnDeadOrders };
