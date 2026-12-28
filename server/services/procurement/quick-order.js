/**
 * procurement/quick-order.js — Order on a product of the Complete sheets (owner 2026-12-28: "2 tabs should just order it. There
 * should be a pop-up that says ordered."): two taps, then the order Mac buys one container, with no cart and no second look.
 *
 * It is the cart's own order (tech-cart.js). The office's line gets metadata.quick = { by, at, test } with the question for the
 * store's total, which takes it out of the cart. settleQuickOrder() then gives Buy (buyQuote) at that total, whatever it is: the
 * owner wanted no limit against the price shown, so only the limits for one order and for the week stop it. The mark is gone after
 * either answer, so two taps buy at most once. Refused, the line is back in the cart and one alert says why.
 * A technician's goes through their own cart (orderCart): bought alone when the owner allows it, else the office is asked.
 *
 * A product the portal cannot order is put in the cart. `order` in readQuickOrders says which of the two a tap will do.
 */
const db = require('../../models/db');
const { techCartOrdersLive, officeCartOrdersLive } = require('../../config/feature-gates');
const { restockMeta, orderStateFor } = require('../inventory-restock-queue');
const { createOrderScreenRequest } = require('../inventory-order-sizes');
const { SOURCE_TECH_CART } = require('./live-restock-request');
const { linesFor } = require('./order-cart');
const { liveQuote } = require('./cart-quote');
const { whyWords, tellStopped } = require('./cart-stop');
const techCart = require('./tech-cart');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_PRODUCTS = 100;
const refuse = (message, code, statusCode = 409) => Object.assign(new Error(message), { statusCode, code, isOperational: true });

// Whether this person's tap may buy now, before looking at any product.
const mayBuy = async (person, now) => (person.isAdmin ? officeCartOrdersLive() : techCartOrdersLive() && Boolean(await techCart.buysOnOwn(person.id, now)));

// Which of these lines the portal can order inside the limits now.
async function buyableNow(lines, person, now) {
  const { limitRefusal } = require('./cart-order-dispatch');
  const buyable = new Set();
  if (!(await mayBuy(person, now))) return buyable;
  const stores = new Map();
  for (const line of lines.filter(techCart.isBuyable)) {
    if (!stores.has(line.store.id)) stores.set(line.store.id, await techCart.portalOrders([line]));
    if (stores.get(line.store.id) && !(await limitRefusal(db, { cents: line.costCents, now }))) buyable.add(line.productId);
  }
  return buyable;
}

// Product id -> what one tap would order: the line already in this person's cart, else one container.
async function offersFor(asked, person, now) {
  const productIds = [...new Set(asked.filter((id) => UUID_RE.test(id)).map((id) => id.toLowerCase()))];
  if (productIds.length > MAX_PRODUCTS) throw refuse(`Ask for ${MAX_PRODUCTS} products at most.`, 'too_many', 400);
  const viewer = { isAdmin: person.isAdmin, actorId: person.id || null };
  const orders = [...await orderStateFor(productIds, viewer)].filter(([, order]) => order.orderSize);
  const lines = await linesFor(orders.map(([id, { orderSize, request }]) => ({
    id: request?.id || null, product_id: id, requested_quantity: request?.quantity || orderSize.amountPerUnit, unit: orderSize.unit,
  })), { now, viewer });
  const free = lines.filter(({ order }) => !order.onList || order.request);
  const buyable = await buyableNow(free, person, now);
  return new Map(lines.map((line) => [line.productId, { line, onList: free.includes(line) ? null : line.order.onList, buys: buyable.has(line.productId) }]));
}

/** For each product this person may order: `order` ('buy' or 'add'), what one tap sends, `onList` when it is on its way, and for the office the price. */
async function readQuickOrders({ productIds, person, now = new Date() }) {
  const offers = await offersFor(productIds, person, now);
  return { products: Object.fromEntries([...offers].map(([id, { line, onList, buys }]) => [id, {
    order: buys ? 'buy' : 'add', onList, sizeKey: line.order.orderSize.key, quantity: line.quantity, amountText: line.amountText, ...(person.isAdmin ? { cents: line.costCents } : {}),
  }])) };
}

// Refuses what the portal cannot send. Our price list must name the item the way the order needs it, or the store would never be asked.
async function checkItem({ line, buys }) {
  if (!buys) throw refuse('Not a product the portal orders', 'store_by_hand');
  if (line.requestId && await require('./tech-auto-buy').cameInStop(db, [line.requestId])) throw refuse('Already here', 'came_in');
  const pricing = await require('./auto-reorder').vendorPricingFor(db, line.productId, line.store.id);
  if (!pricing?.vendor_sku) throw refuse('No SKU', 'no_sku');
  // The Mac's adapter orders whole packages (adapters/siteone-cdp.js).
  const { error } = require('./order-dispatch').vendorOrderQuantity({ adapter: { packagedQuantity: true }, request: { requested_quantity: line.quantity, unit: line.order.orderSize.unit }, pricing });
  if (error) throw refuse('The size does not match', error);
}

// The branch this person's own supply store names, else the usual one.
async function branchFor(line, person) {
  const own = person.id && await db('technicians').where({ id: person.id }).first('supply_store');
  return (await techCart.readPickup([line.store.id], { supplyStore: own?.supply_store }))?.usual || null;
}

async function sendOfficeOrder(line, requestId, person, now) {
  if (await techCart.macTrouble(now) === 'offline') return { state: 'cart', why: whyWords('mac_offline') }; // nobody would place it
  await techCart.orderOfficeCart({ requestIds: [requestId], shownCents: line.costCents, branchId: await branchFor(line, person), quick: { by: person.id, at: now.toISOString() }, now });
  return { state: 'ordered' };
}
async function sendTechOrder(line, requestId, person, now) {
  await techCart.orderCart({
    requestIds: [requestId], techId: person.id, techName: person.name, branchId: await branchFor(line, person),
    buy: { storeId: line.store.id, quantities: { [requestId]: line.quantity } }, now,
  });
  const { metadata } = await db('product_restock_requests').where({ id: requestId }).first('metadata');
  return { state: restockMeta(metadata).cart?.auto ? 'ordered' : 'asked' };
}

// The line in this person's cart, made when there is none; null when someone else has it on the list by now.
async function putInCart({ line, body, person, inventoryOperations, withoutOrderDetails }) {
  if (line.requestId) return line.requestId;
  const { restockRequest } = await createOrderScreenRequest({
    db, inventoryOperations, withoutOrderDetails, body: { productId: line.productId, count: 1, sizeKey: body.sizeKey },
    isAdmin: person.isAdmin, actorId: person.id, actorName: person.name, techSource: techCartOrdersLive() ? SOURCE_TECH_CART : undefined,
  });
  return restockRequest?.id || null;
}

/**
 * The second tap. `body`: { productId, sizeKey, quantity, cents, buy }, as the button showed them. Returns `state`: 'ordered' (handed to
 * the Mac), 'cart' (with `why` when it was meant to be bought), 'asked' (the office decides) or 'listed' (on its way already).
 */
async function quickOrder({ body, person, inventoryOperations, withoutOrderDetails, now = new Date() }) {
  const productId = String(body.productId).toLowerCase();
  const offer = (await offersFor([productId], person, now)).get(productId);
  if (!offer) throw refuse('Product not found', 'product_not_found', 404);
  const { line, onList } = offer;
  if (onList) return { state: 'listed', why: onList };
  const sameOffer = line.order.orderSize.key === body.sizeKey && line.quantity === Number(body.quantity) && (!person.isAdmin || line.costCents === body.cents);
  if (!sameOffer) throw refuse('The price or size changed. Check it and tap again.', 'offer_changed');
  const requestId = await putInCart({ line, body, person, inventoryOperations, withoutOrderDetails });
  if (!requestId) return { state: 'listed', why: 'On the list' };
  if (body.buy !== true) return { state: !person.isAdmin && !techCartOrdersLive() ? 'asked' : 'cart' };
  try {
    await checkItem(offer);
    return await (person.isAdmin ? sendOfficeOrder : sendTechOrder)(line, requestId, person, now);
  } catch (err) {
    if (!err.isOperational) throw err;
    return { state: 'cart', why: whyWords(err.code) };
  }
}

const quickRows = (conn) => conn('product_restock_requests').where({ status: 'open' }).whereRaw("metadata->'quick' IS NOT NULL");

/** The office's quick orders still to be decided: the store answered, or will not any more (`quote` null). `{ row, quote }` each. */
async function answeredQuickOrders(conn, now = new Date()) {
  const rows = await quickRows(conn).orderBy('id');
  return rows.map((row) => ({ row, quote: liveQuote([row], now) })).filter(({ quote }) => quote?.state !== 'asked');
}

// Null when it was bought, else why not.
async function buyOrWhy({ row, quote }, now) {
  if (!quote) return 'approval_expired';
  if (quote.state === 'stopped') return quote.why;
  const { quick } = restockMeta(row.metadata);
  if (quick.test !== require('./cart-order-dispatch').isTestRun(process.env)) return 'switch_changed'; // tapped in a test, or for real
  if (await techCart.macTrouble(now) === 'offline') return 'mac_offline';
  try {
    await techCart.buyQuote({ quoteId: quote.id, totalCents: quote.totalCents, payCard: quote.payCard, adminId: quick.by, quick: true, now });
    return null;
  } catch (err) {
    if (!err.isOperational) throw err; // still `quick`: tried again
    return err.code;
  }
}

/** Buys it at the store's own total, or puts it back in the cart with one alert that says why. */
async function settleQuickOrder(tap, now = new Date()) {
  const why = await buyOrWhy(tap, now);
  if (!why) return;
  await db.transaction(async (trx) => {
    const row = await quickRows(trx).where({ id: tap.row.id }).forUpdate().first();
    if (!row) return; // bought by another run meanwhile, or taken off
    const { quick: _tapped, ...metadata } = restockMeta(row.metadata);
    const stop = { why, requestId: row.id, at: now.toISOString() };
    await trx('product_restock_requests').where({ id: row.id }).update({ metadata: JSON.stringify({ ...metadata, stop }), updated_at: new Date() });
    // "By request only" already has its own alert (cart-quote.js).
    if (why !== 'by_request') await tellStopped(trx, { orderId: metadata.quote?.id || row.id, rows: [row], vendorId: metadata.quote?.vendorId, stop });
  });
}

module.exports = { readQuickOrders, quickOrder, answeredQuickOrders, settleQuickOrder };
