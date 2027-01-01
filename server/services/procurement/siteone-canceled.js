/**
 * procurement/siteone-canceled.js — an order SiteOne canceled (owner 2027-01-01): it leaves Truck, its products go back in the cart,
 * and the office gets one notice. Nothing is ordered again by itself.
 *
 * The account says it was canceled (siteone-account-orders.js). One the portal placed is recorded as a vendor cancellation
 * (order-revoke.js), and each of its lines becomes a new line in the cart it came from, since a line keeps its one store order for
 * good. From one placed on siteone.com, the products we carry come back in the amounts that were ordered. Never stock.
 *
 * Part of the five-minute pass (scheduler.js). A pass that dies is done again: `cancel_handled_at` is set with the lines and the notice,
 * and an order already recorded as canceled is not recorded twice.
 */
const db = require('../../models/db');
const logger = require('../logger');
const { restockMeta } = require('../inventory-restock-queue');
const { convertInventoryQuantity } = require('../inventory-units');
const { buildOrderSize, loadVerifiedPackSizes } = require('../inventory-order-sizes');
const { findLiveRestockRequest } = require('./live-restock-request');
const { accountOrders, stopOf } = require('./siteone-account-orders');
const { revokeBlocker, revokeOrder } = require('./order-revoke');
const { lockStore, endStops } = require('../truck-stops');

const PAGE_WAIT_MS = 4 * 60 * 60 * 1000;
const OFFICE_CART = 'admin_order_screen';
const KEPT = ['product_id', 'scheduled_service_id', 'customer_id', 'priority', 'requested_quantity', 'unit', 'current_stock', 'target_stock', 'vendor', 'needed_by', 'reason', 'created_by', 'created_by_name'];

// The portal's own order lines under this number or its PO.
async function ledgerRows(conn, { number, poNumber }) {
  const { _internals: { poNumberFor } } = require('./order-dispatch');
  const rows = await conn('vendor_orders').where({ adapter: 'siteone' }).whereNotNull('restock_request_id').whereNotNull('placed_at').orderBy('id');
  const names = [number, number.slice(1), poNumber].filter(Boolean).map((name) => name.toUpperCase());
  return rows.filter((row) => [poNumberFor(row), row.external_order_number].some((name) => name && names.includes(String(name).toUpperCase())));
}

// What SiteOne canceled is recorded first, so the order guards let its products be ordered again. Ordered lines that were received stay received.
async function recordCanceled(rows) {
  for (const row of rows) {
    const blocker = revokeBlocker(row);
    if (blocker?.code === 'already_revoked') continue;
    if (blocker) throw new Error(blocker.message);
    await revokeOrder(row).catch((err) => { if (err.requestStatus !== 'received') throw err; });
  }
}

const keptOf = (request) => Object.fromEntries(KEPT.map((column) => [column, request[column]]));
const stopMark = (now) => ({ why: 'store_canceled', at: now.toISOString() });

// A line of ours as it was before it was ordered. One the portal would order by itself goes in the office's cart instead.
function lineAgain(request, now) {
  const { cart, splitFrom } = restockMeta(request.metadata);
  const before = cart?.before;
  return { ...keptOf(request), source: before?.source || OFFICE_CART, metadata: { ...(before?.cart ? { cart: before.cart } : {}), ...(splitFrom && { splitFrom }), stop: stopMark(now) } };
}

// A cart line for each of our products a store canceled, in the amount it canceled. `items`: { productId, quantity } in containers.
async function storeLines(trx, items, now) {
  const ours = items.filter(({ productId, quantity }) => productId && quantity > 0);
  const products = await trx('products_catalog').whereIn('id', ours.map(({ productId }) => productId)).orderBy('id').select('id', 'inventory_unit', 'container_size', 'inventory_on_hand');
  const packSizes = await loadVerifiedPackSizes(trx, products.map(({ id }) => id));
  return products.flatMap((product) => {
    const size = buildOrderSize(product, packSizes[product.id]);
    const count = ours.filter(({ productId }) => productId === String(product.id)).reduce((sum, { quantity }) => sum + quantity, 0);
    return size ? [{ product_id: product.id, priority: 'normal', requested_quantity: size.amountPerUnit * count, unit: size.unit, current_stock: product.inventory_on_hand, source: OFFICE_CART, metadata: { stop: stopMark(now) } }] : [];
  });
}

async function canceledLines(trx, rows, order, now) {
  if (rows.length) {
    const requests = await trx('product_restock_requests').whereIn('id', rows.map((row) => row.restock_request_id)).where({ status: 'cancelled' }).orderBy('product_id');
    return requests.map((request) => lineAgain(request, now));
  }
  return storeLines(trx, order.items, now);
}

const addLine = async (trx, line) => (await trx('product_restock_requests').insert({ ...line, status: 'open', metadata: JSON.stringify(line.metadata) }).returning('id'))[0].id;

// The request staff marked as bought, whatever became of an automatic order before it: open again in the office's cart. The cart leaves
// out one the portal ever tried to order, so a new line takes its place.
async function reopenBought(trx, live, stop, canceled) {
  const { lastManualAction: _bought, ...metadata } = restockMeta(live.metadata);
  const change = (values) => trx('product_restock_requests').where({ id: live.id }).update({ ...values, updated_at: new Date() });
  const amount = canceled ? convertInventoryQuantity(canceled.requested_quantity, canceled.unit, live.unit) : null;
  // The store canceled only part of it: that part goes in the cart, and the rest is still on its way. `splitFrom`: the rest
  // does not hold this part's order back (live-restock-request.js exceptSplitRest).
  if (amount > 0 && Number(live.requested_quantity) - amount > 0.001) {
    await change({ requested_quantity: Number(live.requested_quantity) - amount });
    return addLine(trx, { ...keptOf(live), requested_quantity: amount, source: OFFICE_CART, metadata: { stop, splitFrom: live.id } });
  }
  if (await trx('vendor_orders').where({ restock_request_id: live.id }).first('id')) {
    await change({ status: 'cancelled' });
    return addLine(trx, { ...keptOf(live), source: OFFICE_CART, metadata: { stop } });
  }
  await change({ status: 'open', source: OFFICE_CART, metadata: JSON.stringify({ ...metadata, stop }) });
  return live.id;
}

/** Opens the request staff marked as bought by hand again. `canceled`: the line the store canceled (storeLines), all of it without one. `when`: whether it is the one. Its id in a cart, or null when nothing of it is in one. */
async function reopenByHand(trx, found, { now, canceled = null, when = () => true }) {
  if (found?.status !== 'ordered') return found?.id || null;
  // The caller holds the product, and a staff action takes the request first, so waiting here could deadlock: one in use fails this pass, and the next tries again.
  const live = await trx('product_restock_requests').where({ id: found.id }).forUpdate().noWait().first();
  if (live.status !== 'ordered') return live.status === 'open' ? live.id : null;
  if (restockMeta(live.metadata).lastManualAction?.action !== 'mark_ordered' || !when(live)) return null;
  return reopenBought(trx, live, stopMark(now), canceled);
}

// One product's line. The one staff marked as bought is the same need, so it opens again; anything else on its way or in a cart already is left alone.
async function putBack(trx, line) {
  await trx('products_catalog').where({ id: line.product_id }).forUpdate().first('id');
  const live = await findLiveRestockRequest(trx, line.product_id, { preferActorId: line.created_by || null });
  if (!live) return addLine(trx, line);
  return reopenByHand(trx, live, { now: new Date(line.metadata.stop.at), canceled: line });
}

function noticeWhy(names, back) {
  const { cutAtWord } = require('../admin-alert-compose');
  const named = names.length === 1 ? cutAtWord(names[0], 45) : `Its ${names.length} products`;
  const are = names.length === 1 ? 'is' : 'are';
  if (back) return `${named} ${are} back in the cart, and nothing was ordered again.`;
  return names.length ? `${named} ${are} not in the cart, so order again if you still need it.` : 'Nothing was ordered again, so check if you still need it.';
}

/** The one notice. What went below zero and was "on the way" has this one instead. `names`: what the order held. */
async function tellOffice(trx, { key: order, action, names: held }, requestIds) {
  const { raiseAdminAlert } = require('../admin-alert-compose');
  const { stockShortfallKey } = require('../inventory-operations');
  const key = `cart-stopped:${order}`; // closes as a stopped cart order does, once its lines are dealt with (cart-stop.js)
  const back = await trx('product_restock_requests as prr').join('products_catalog as pc', 'pc.id', 'prr.product_id').whereIn('prr.id', requestIds)
    .select('pc.id', trx.raw("coalesce(nullif(pc.display_name, ''), pc.name) as name"));
  const names = back.length ? back.map(({ name }) => name) : held;
  await require('../admin-alert-episodes').closeAdminAlertKeys(trx, back.map(({ id }) => stockShortfallKey(id)), 'store_canceled', { resolution: 'The store canceled the order, so it is in the cart again' });
  await raiseAdminAlert('alert', {
    area: 'Inventory', action, why: noticeWhy(names, back.length > 0), severity: 'needs-you', who: 'person',
    subject: { type: 'check', id: key }, link: '/admin/schedule?cart=1', doneWhen: 'restock_request_closed',
  }, { bell: true, dedupeKey: key, trx, metadata: { dedupeKey: key, restockRequestIds: requestIds } });
}

// Nobody drives to a store for it: the stop added there goes, unless something else waits at that branch.
async function endStopFor(trx, { canceledAt }, { stopKey, now }) {
  const left = await require('../truck-day').readPickups({ conn: trx, now });
  if (!left.some((store) => store.stopKey === stopKey)) await endStops(trx, { stopKey, now, addedBy: canceledAt });
}

async function handleCanceled(order, { conn, now }) {
  const rows = await ledgerRows(conn, order);
  // Its page, which names its PO and products, was not read yet: the Mac looks again within the hour. After four hours the office hears without it.
  if (!rows.length && !order.pageRead && now - order.canceledAt < PAGE_WAIT_MS) return;
  await recordCanceled(rows);
  const { stopKey } = stopOf(order);
  await conn.transaction(async (trx) => {
    if (stopKey) await lockStore(trx, stopKey);
    const held = await trx('siteone_orders').where({ order_number: order.number }).whereNull('cancel_handled_at').forUpdate().first('order_number');
    if (!held) return;
    const requestIds = [];
    for (const line of await canceledLines(trx, rows, order, now)) requestIds.push(await putBack(trx, line));
    await tellOffice(trx, { key: `siteone-${order.number}`, action: `SiteOne canceled order ${order.number}`, names: order.items.map(({ name }) => name) }, requestIds.filter(Boolean));
    await trx('siteone_orders').where({ order_number: order.number }).update({ cancel_handled_at: now });
    if (stopKey) await endStopFor(trx, order, { stopKey, now });
  });
}

/** Every order newly read as canceled. Never throws: one that fails is tried again on the next pass. */
async function returnCanceledOrders({ conn = db, now = new Date() } = {}) {
  try {
    const numbers = await conn('siteone_orders').whereNotNull('canceled_at').whereNull('cancel_handled_at').pluck('order_number');
    if (!numbers.length) return;
    const account = await accountOrders(conn, now);
    for (const number of numbers.filter((one) => account.has(one))) {
      await handleCanceled(account.get(number), { conn, now }).catch((err) => logger.error(`[siteone-canceled] ${number} not handled: ${err.message}`));
    }
  } catch (err) {
    logger.warn(`[siteone-canceled] canceled orders not read: ${err.message}`);
  }
}

module.exports = { returnCanceledOrders, storeLines, reopenByHand, tellOffice };
