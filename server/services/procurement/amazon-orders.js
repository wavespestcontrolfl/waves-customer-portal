/**
 * procurement/amazon-orders.js — ordering from Amazon Business by Punchout (owner 2026-12-27). A person fills the cart on
 * Amazon's own site, Amazon sends it back to the portal, and Buy in the portal orders exactly that cart. Messages: amazon-cxml.js.
 *
 * What must hold:
 *   - Amazon delivers every order it is sent, the same one twice included. So a cart is claimed in the database before the
 *     one request goes out, and nothing here ever sends a second one: not after an error, a timeout or a restart.
 *   - An answer that is not a clear yes or a clear no is "check Amazon": counted in full, the office is told, and no other
 *     Amazon cart can be bought until a person says whether that one went through.
 *   - The limits are the ones every cart order has, one order's and the company's week, checked under their one lock (limitRefusal).
 *   - A yes from Amazon means it has the order. It can still refuse it by email, so the cart says sent, never bought.
 *   - Stock never changes here. The delivery email does that, for what it can match (purchase-receipts/sweep.js).
 */
const { randomUUID, randomBytes, createHash } = require('crypto');
const db = require('../../models/db');
const logger = require('../logger');
const { amazonPunchoutLive } = require('../../config/feature-gates');
const { portalUrl } = require('../../utils/portal-url');
const { auditVendorOrder } = require('../audit-log');
const cxml = require('./amazon-cxml');
const { CAPS_LOCK_KEY, CART_APPROVAL_MS } = require('./order-dispatch');
const { limitRefusal } = require('./cart-order-dispatch');
const { whyWords } = require('./cart-stop');

const ADAPTER = 'amazon';
const VENDOR_CODE = 2; // .claude/vendor-codes.md
const SETUP_URL = 'https://abintegrations.amazon.com/punchout';
const RETURN_PATH = '/api/public/amazon-cart';
const SHOPPING_MS = 2 * 3600 * 1000; // how long the return address works
const ANSWER_MS = 30000;
const SEND_WITHIN_MS = 60 * 1000; // from the claim to the request: what the claim checked (age, limits, the week) is never older than this
const DEAD_MS = 10 * 60 * 1000; // far past both: the process that sent it is gone
const SHOWN_MS = 7 * 24 * 3600 * 1000; // how long a finished order stays in the cart, so a late no from Amazon can be told
const WAITING_SHOWN_MS = 24 * 3600 * 1000; // how long a cart nobody bought stays in the list (it can be bought for two hours)
const NOT_TAKEN = new Set([400, 401, 403, 406]); // cXML answers that say the order was refused as it stands
const UNCLEAR = 'ambiguous_after_submit';
const STATES = { placing: 'ordering', placed: 'sent', needs_review: 'check', failed: 'stopped' }; // the ledger's word, as the cart shows it

const refuse = (message, code, statusCode = 409) => Object.assign(new Error(message), { statusCode, code });
const hashOf = (token) => createHash('sha256').update(token).digest('hex');
const alertKey = (cartId) => `amazon-order:${cartId}`;

const ORDER_HOST = /(^|\.)(amazon|amazonsedi)\.com$/; // the order carries the secret: it goes to Amazon only
function isAmazonAddress(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && ORDER_HOST.test(url.hostname);
  } catch { return false; }
}

/**
 * Amazon's settings, or null when one is missing or wrong. The mode is said in full, 'test' or 'live': a slip reads as off,
 * never as the other one. `extraCents`: the most Amazon's own order safeguards let an order cost over its cart (shipping: its
 * price safeguard is per piece and must allow no increase); without a limit on Amazon's side ours would not hold. Both modes need it, because Amazon's page, not this
 * setting, decides if an order is real.
 */
function settings(env = process.env) {
  const found = { login: env.AMAZON_PUNCHOUT_LOGIN, secret: env.AMAZON_PUNCHOUT_SECRET, userEmail: env.AMAZON_PUNCHOUT_USER_EMAIL, orderUrl: env.AMAZON_PUNCHOUT_ORDER_URL };
  if (!Object.values(found).every((value) => String(value || '').trim())) return null;
  if (!isAmazonAddress(found.orderUrl)) return null;
  const extra = String(env.AMAZON_PUNCHOUT_MAX_EXTRA_CENTS ?? '').trim();
  if (!/^\d{1,5}$/.test(extra) || !['test', 'live'].includes(env.AMAZON_PUNCHOUT_MODE)) return null;
  return { ...found, live: env.AMAZON_PUNCHOUT_MODE === 'live', extraCents: Number(extra) };
}

/** The settings when ordering is on: the switch, and every setting right. Else null. */
const orderingConfig = (env = process.env) => (amazonPunchoutLive(env) ? settings(env) : null);

function mustBeOn(env) {
  const config = orderingConfig(env);
  if (!config) throw refuse('Amazon ordering is switched off.', 'switched_off');
  return config;
}

const headerOf = ({ login, secret, live }) => ({ login, secret, live, payloadId: `${randomUUID()}@waves-portal`, at: new Date() });

async function post(url, body, fetchImpl) {
  const answer = await fetchImpl(url, { method: 'POST', headers: { 'Content-Type': 'text/xml; charset=UTF-8' }, body, redirect: 'error', signal: AbortSignal.timeout(ANSWER_MS) });
  return { http: answer.status, xml: await answer.text() };
}

/** Opens a shopping session for one staff member: `{ url }`, Amazon's own page. Buys nothing. */
async function startShopping({ adminId, env = process.env, fetchImpl = fetch }) {
  const config = mustBeOn(env);
  const token = randomBytes(32).toString('hex');
  const [cart] = await db('amazon_carts').insert({
    started_by: adminId, test_mode: !config.live, buyer_cookie: randomUUID(), return_token_hash: hashOf(token), return_expires_at: new Date(Date.now() + SHOPPING_MS),
  }).returning(['id', 'buyer_cookie']);
  const body = cxml.setupRequest(headerOf(config), { buyerCookie: cart.buyer_cookie, userEmail: config.userEmail, returnUrl: portalUrl(`${RETURN_PATH}/${token}`) });
  const url = await post(config.live ? SETUP_URL : `${SETUP_URL}/test`, body, fetchImpl).then(({ xml }) => cxml.readSetup(xml)).catch((err) => {
    logger.error(`[amazon-cart] ${cart.id} setup: ${err.name}`);
    return null;
  });
  if (!url) throw refuse('Amazon did not open. Try again in a minute.', 'amazon_down', 503);
  return { url };
}

/**
 * The cart Amazon's page posts through the staff member's browser, so nobody is signed in here: the token is the only key,
 * it works once, and all it can do is store a waiting cart. `false`: unknown, used or expired. Throws `badMessage`, before
 * the token is looked up, so a bad message says nothing about it.
 */
async function receiveCart({ token, xml, now = new Date() }) {
  const { buyerCookie, lines, itemCents, shippingCents, taxCents, totalCents } = cxml.readCart(xml);
  const waiting = () => db('amazon_carts').where({ return_token_hash: hashOf(token), status: 'started' }).where('return_expires_at', '>', now);
  const session = await waiting().first('id', 'buyer_cookie');
  if (!session || buyerCookie !== session.buyer_cookie) return false;
  if (!lines.length) return { empty: true }; // they left without a cart; the same page can still send one
  const stored = await waiting().where({ id: session.id }).update({
    status: 'returned', returned_at: now, updated_at: now, lines: JSON.stringify(lines), item_cents: itemCents, shipping_cents: shippingCents, tax_cents: taxCents, total_cents: totalCents,
  });
  return stored === 1 ? { empty: false } : false;
}

// The most the order can cost: what Amazon lets it go over the cart, and 10% tax on all of it (Florida's with any county's is
// under that) or the cart's own tax if that is more. The cart's tax is only an estimate: Amazon works it out again.
const countedCents = (cart, { extraCents }) => {
  const taxed = cart.item_cents + (cart.shipping_cents || 0) + extraCents;
  return taxed + Math.max(cart.tax_cents || 0, Math.ceil(taxed * 0.1));
};

const amazonOrders = (conn) => conn('vendor_orders').whereNotNull('amazon_cart_id');
// Sent, and nobody knows yet whether Amazon has it: being sent now, or waiting for a person to look.
const unsettled = (conn) => amazonOrders(conn).whereIn('status', ['placing', 'needs_review']).whereRaw("NULLIF(evidence->>'revokedAt', '') IS NULL");
const lockLimits = (trx) => trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [CAPS_LOCK_KEY]);

// Which of these Amazon carts were sent before, by Amazon's own number: the same one can come back through two of our sessions.
const cartNumber = (cart) => cxml.amazonCartOf(cart.lines[0]);
async function sentNumbers(conn, carts) {
  const number = "split_part(lines->0->>'auxiliaryId', ',', 1)";
  const sent = await conn('amazon_carts').where({ status: 'sent' }).whereRaw(`${number} = ANY(?)`, [carts.map(cartNumber)]).select(conn.raw(`${number} as number`));
  return new Set(sent.map((row) => row.number));
}
const SENT_BEFORE = 'This Amazon cart was already sent. Fill a new one on Amazon.';

/** Why this cart cannot be bought now, or null. */
function cartRefusal(cart, { totalCents, maxCents, config, now }) {
  if (cart?.status !== 'returned') return refuse('This cart was already sent or removed.', 'cart_used');
  if (cart.total_cents !== totalCents || countedCents(cart, config) !== maxCents) return refuse('The cart changed. Reload and check it.', 'cart_changed');
  if (cart.test_mode === config.live) return refuse('A setting changed. Fill a new cart on Amazon.', 'switch_changed');
  if (now.getTime() - new Date(cart.returned_at).getTime() > CART_APPROVAL_MS) return refuse('This cart is more than two hours old. Fill a new one on Amazon.', 'cart_expired');
  return null;
}

/** Claims the cart for one order, in one transaction: from its commit on, no other tap can send it. */
async function claimCart(trx, { cartId, totalCents, maxCents, adminId, config, env }) {
  await lockLimits(trx);
  const now = new Date(); // after the wait for the lock
  const cart = await trx('amazon_carts').where({ id: cartId }).forUpdate().first();
  const no = cartRefusal(cart, { totalCents, maxCents, config, now });
  if (no) throw no;
  if (await unsettled(trx).first('id')) throw refuse('Check the last Amazon order first.', 'order_unclear');
  // Ordered once, for ever: also when a person said the first one is not on Amazon.
  if ((await sentNumbers(trx, [cart])).size) throw refuse(SENT_BEFORE, 'cart_used');
  const cents = countedCents(cart, config);
  const over = await limitRefusal(trx, { cents, now, env });
  if (over) throw refuse(`${whyWords(over.reason)}. Nothing was ordered.`, over.reason);
  const vendor = await trx('vendors').where({ code: VENDOR_CODE }).first('id');
  const poNumber = `WAVES-${cart.id.replace(/-/g, '').slice(0, 10).toUpperCase()}`;
  await trx('amazon_carts').where({ id: cart.id }).update({ status: 'sent', updated_at: now });
  const [order] = await trx('vendor_orders').insert({
    amazon_cart_id: cart.id, vendor_id: vendor?.id || null, adapter: ADAPTER, status: 'placing', amount_cents: cents, created_at: now, updated_at: now,
    request_payload: JSON.stringify({ poNumber, totalCents, testMode: cart.test_mode, boughtBy: adminId }), evidence: JSON.stringify({ armedAt: now.toISOString() }),
  }).returning(['id', 'vendor_id', 'amount_cents', 'amazon_cart_id']);
  return { cart, order, poNumber, claimedAt: now.getTime() };
}

async function tellOffice(trx, order) {
  const key = alertKey(order.amazon_cart_id);
  await require('../admin-alert-compose').raiseAdminAlert('alert', {
    area: 'Inventory', action: 'check if Amazon took the last order',
    why: 'Amazon did not answer clearly, so look at the orders on Amazon before anything is bought there again.',
    severity: 'needs-you', who: 'person', subject: { type: 'check', id: key }, link: '/admin/schedule?cart=1', doneWhen: 'order_reconciled',
  }, { bell: true, dedupeKey: key, dedupeOpenOnly: true, trx, metadata: { dedupeKey: key } });
}

/** Writes how the order went, once: only a row still `placing` can be settled. `status`: placed, failed or needs_review. */
async function settle(conn, order, { status, error = null, answer = null, staleBefore = null }) {
  return conn.transaction(async (trx) => {
    const now = new Date();
    const changed = await trx('vendor_orders').where({ id: order.id, status: 'placing' }).where('updated_at', '<', staleBefore || 'infinity').update({
      status, error, updated_at: now, ...(status === 'failed' ? {} : { placed_at: now }), ...(answer == null ? {} : { response_payload: JSON.stringify({ cxmlStatus: answer }) }),
    });
    if (changed !== 1) return false;
    if (status === 'needs_review') await tellOffice(trx, order);
    await auditVendorOrder({ vendor_order_id: order.id, restock_request_id: null, vendor_id: order.vendor_id, adapter: ADAPTER, outcome: status, amount_cents: order.amount_cents, reason: error, trx });
    return true;
  });
}

/**
 * Amazon's answer came after the row was settled without it: recovery took the order for lost, and a person may have said it is
 * not there. Unless Amazon clearly said no, it then counts again and goes back to a person. That is saved before the office is
 * told, so an alert that fails cannot take the order out of the limits again: `alertDue` stays, and recovery tells them.
 */
async function settleLate(order, { status, answer }) {
  if (status === 'failed') return;
  const reason = status === 'placed' ? 'Amazon said yes late' : 'sent late, no clear answer';
  const restored = await db.transaction(async (trx) => {
    await lockLimits(trx);
    const now = new Date();
    const changed = await trx('vendor_orders').where({ id: order.id }).whereRaw("(status <> 'placed' OR NULLIF(evidence->>'revokedAt', '') IS NOT NULL)").update({
      status: 'needs_review', error: `${UNCLEAR}: ${reason}`, placed_at: now, updated_at: now, response_payload: JSON.stringify({ cxmlStatus: answer }),
      evidence: trx.raw("(evidence - 'revokedAt' - 'revokedBy') || ?::jsonb", [JSON.stringify({ lateAnswerAt: now.toISOString(), alertDue: true })]),
    });
    if (changed !== 1) return false;
    await auditVendorOrder({ vendor_order_id: order.id, restock_request_id: null, vendor_id: order.vendor_id, adapter: ADAPTER, outcome: 'needs_review', amount_cents: order.amount_cents, reason, trx });
    return true;
  });
  if (restored) await tellDue(db, order);
}

/** The alert an order still owes the office. Whoever takes `alertDue` off raises it, so it is raised once; if that fails, it is back. */
async function tellDue(conn, order) {
  await conn.transaction(async (trx) => {
    const due = await unsettled(trx).where({ id: order.id }).whereRaw("evidence->>'alertDue' = 'true'").update({ evidence: trx.raw("evidence - 'alertDue'") });
    if (due === 1) await tellOffice(trx, order);
  }).catch((err) => logger.error(`[amazon-cart] ${order.amazon_cart_id} alert not raised, will try again: ${err.message}`));
}

// Amazon answers twice, in HTTP and in the cXML inside it. A yes or a no is clear only when the two do not disagree.
const readOutcome = ({ http, code }) => {
  const agree = http === 200 || http === code;
  if (agree && code === 200) return { status: 'placed', answer: code };
  return agree && NOT_TAKEN.has(code) ? { status: 'failed', error: `refused_by_store: ${code}`, answer: code } : { status: 'needs_review', error: `${UNCLEAR}: ${code || 'no answer'}${agree ? '' : `, HTTP ${http}`}`, answer: code };
};

/** Buy: `totalCents` is the total on the button, `maxCents` the most it can cost, shown with it. Sends the cart to Amazon once. */
async function buyCart({ cartId, totalCents, maxCents, adminId, env = process.env, fetchImpl = fetch }) {
  const config = mustBeOn(env);
  const { cart, order, poNumber, claimedAt } = await db.transaction((trx) => claimCart(trx, { cartId, totalCents, maxCents, adminId, config, env }));
  const body = cxml.orderRequest(headerOf(config), { poNumber, userEmail: config.userEmail, lines: cart.lines, itemCents: cart.item_cents, shippingCents: cart.shipping_cents, taxCents: cart.tax_cents });
  // The last look before it goes out: if this process stood still, before it or during it, nothing is sent, and it says so.
  const lookedAt = Date.now();
  const mine = await db('vendor_orders').where({ id: order.id, status: 'placing' }).where('updated_at', '>=', new Date(lookedAt - SEND_WITHIN_MS)).update({ updated_at: new Date(lookedAt) });
  if (mine !== 1 || Date.now() - claimedAt > SEND_WITHIN_MS) return { state: await settle(db, order, { status: 'failed', error: 'not_sent: the portal was too slow' }) ? STATES.failed : 'check' };
  const outcome = await post(config.orderUrl, body, fetchImpl).then(({ http, xml }) => readOutcome({ http, code: cxml.readStatus(xml) })).catch((err) => {
    logger.error(`[amazon-cart] ${cart.id} order sent, no answer: ${err.name}`);
    return readOutcome({ http: 200, code: null });
  });
  // If this write fails, the row stays `placing` and markDeadOrders asks a person.
  if (await settle(db, order, outcome)) return { state: STATES[outcome.status] };
  await settleLate(order, outcome);
  return { state: 'check' };
}

/** Orders whose process died before it wrote Amazon's answer: a person looks. Never sent again. And alerts that failed. */
async function markDeadOrders({ conn = db, now = new Date(), staleBefore = new Date(now.getTime() - DEAD_MS) } = {}) {
  const dead = await amazonOrders(conn).where({ status: 'placing' }).where('updated_at', '<', staleBefore).select('id', 'vendor_id', 'amount_cents', 'amazon_cart_id');
  for (const order of dead) await settle(conn, order, { status: 'needs_review', error: 'stale_placing: the portal stopped while it was sent', staleBefore });
  for (const order of await unsettled(conn).whereRaw("evidence->>'alertDue' = 'true'").select('id', 'amazon_cart_id')) await tellDue(conn, order);
  return dead.length;
}

/**
 * What a person saw on Amazon: `there` or `not_there` for an unclear order, `refused` for one that was sent and that Amazon
 * refused later, by email. Each answers one state only, and only the row as the person saw it (`version`), so an old screen
 * or a request sent twice cannot undo what came after. Not there or refused: it stops counting toward the limits, and the row
 * keeps who said so.
 */
const ANSWERS = { there: 'needs_review', not_there: 'needs_review', refused: 'placed' };
async function answerOrder({ cartId, answer, version, adminId }) {
  if (typeof answer !== 'string' || !Object.hasOwn(ANSWERS, answer)) throw refuse('Say if the order is on Amazon.', 'no_answer', 400);
  const seenAt = new Date(typeof version === 'string' ? version : NaN);
  if (Number.isNaN(seenAt.getTime())) throw refuse('Reload the cart and answer again.', 'no_version', 400);
  const wentThrough = answer === 'there';
  return db.transaction(async (trx) => {
    await lockLimits(trx);
    const order = await amazonOrders(trx).where({ amazon_cart_id: cartId, status: ANSWERS[answer], updated_at: seenAt })
      .whereRaw("NULLIF(evidence->>'revokedAt', '') IS NULL").forUpdate().first();
    if (!order) throw refuse('This order was already checked.', 'cart_used');
    const now = new Date();
    const seen = wentThrough ? { confirmedBy: adminId, confirmedAt: now.toISOString() } : { revokedBy: adminId, revokedAt: now.toISOString() };
    await trx('vendor_orders').where({ id: order.id }).update({
      ...(wentThrough ? { status: 'placed', error: null } : {}), evidence: trx.raw("(evidence - 'alertDue') || ?::jsonb", [JSON.stringify(seen)]), updated_at: now,
    });
    await auditVendorOrder({ vendor_order_id: order.id, restock_request_id: null, vendor_id: order.vendor_id, adapter: ADAPTER, outcome: wentThrough ? 'placed' : 'revoked', amount_cents: order.amount_cents, reason: `checked on Amazon: ${answer}`, actor_type: 'admin', actor_id: adminId, trx });
    const ids = await trx('notifications').where({ recipient_type: 'admin' }).whereRaw("metadata->>'dedupeKey' = ?", [alertKey(cartId)]).pluck('id');
    await require('../admin-alert-episodes').closeAdminAlertIds(trx, ids, 'order_reconciled', { resolution: 'Checked on Amazon' });
    return { state: wentThrough ? 'sent' : 'removed' };
  });
}

/** Takes a waiting cart off. Nothing was ordered. */
async function removeCart({ cartId }) {
  if (await db('amazon_carts').where({ id: cartId, status: 'returned' }).update({ status: 'removed', updated_at: new Date() }) !== 1) throw refuse('This cart was already sent or removed.', 'cart_used');
  return { state: 'removed' };
}

// What is wrong with the cart itself, whatever else was ordered.
const ownRefusal = (row, { config, now }) => cartRefusal(row, { totalCents: row.total_cents, maxCents: countedCents(row, config), config, now });

function cartView(row, { config, blocked, now }) {
  const state = row.order_status ? STATES[row.order_status] : 'waiting';
  const no = state === 'waiting' ? (config && ownRefusal(row, { config, now })?.message) || blocked(row) : null;
  return {
    id: row.id, state, why: state === 'stopped' ? 'Amazon did not take it. Nothing was ordered.' : no, testMode: row.test_mode, poNumber: row.po_number, version: row.order_version, at: row.returned_at,
    lines: row.lines.map(({ itemId, name, quantity, unitCents }) => ({ itemId, name, quantity, unitCents })),
    itemCents: row.item_cents, shippingCents: row.shipping_cents, taxCents: row.tax_cents, totalCents: row.total_cents,
    ...(state === 'waiting' && config ? { maxCents: countedCents(row, config) } : {}),
  };
}

/** Amazon in the office's cart: `on`, waiting carts, and what was sent (an unclear one until a person answers). */
async function readAmazonCarts({ env = process.env, now = new Date() } = {}) {
  await markDeadOrders({ now });
  const config = orderingConfig(env);
  const rows = await db('amazon_carts as c').leftJoin('vendor_orders as vo', 'vo.amazon_cart_id', 'c.id')
    .whereRaw("NULLIF(vo.evidence->>'revokedAt', '') IS NULL")
    .where((q) => q.where((back) => back.where('c.status', 'returned').where('c.returned_at', '>', new Date(now.getTime() - WAITING_SHOWN_MS))).orWhere((sent) => sent.where('c.status', 'sent').where((s) => s.whereIn('vo.status', ['placing', 'needs_review']).orWhere('vo.updated_at', '>', new Date(now.getTime() - SHOWN_MS)))))
    .orderBy('c.returned_at').select('c.*', 'vo.status as order_status', 'vo.updated_at as order_version', db.raw("vo.request_payload->>'poNumber' as po_number"));
  if (!rows.length) return { on: Boolean(config), carts: [] };
  const unclear = await unsettled(db).first('id');
  const waiting = config ? rows.filter((row) => row.status === 'returned' && !ownRefusal(row, { config, now })) : [];
  const sentBefore = await sentNumbers(db, waiting);
  const overs = new Map();
  for (const row of waiting) if (!sentBefore.has(cartNumber(row))) overs.set(row.id, await limitRefusal(db, { cents: countedCents(row, config), now, env }));
  const blocked = (cart) => {
    if (!config) return 'Amazon ordering is switched off.';
    if (sentBefore.has(cartNumber(cart))) return SENT_BEFORE;
    if (unclear) return 'Check the last Amazon order first.';
    const over = overs.get(cart.id);
    return over && whyWords(over.reason);
  };
  return { on: Boolean(config), carts: rows.map((row) => cartView(row, { config, blocked, now })) };
}

module.exports = { RETURN_PATH, orderingConfig, startShopping, receiveCart, buyCart, removeCart, answerOrder, markDeadOrders, readAmazonCarts };
