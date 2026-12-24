/**
 * procurement/order-cart.js — the office's cart (owner 2026-12-23): the open lines of the one order list, each with the
 * store to buy it from and about what it costs, and what else is low. READ ONLY: lines are added, changed and marked
 * bought through the restock-request routes, and sent to the store by tech-cart.js; nothing here orders anything.
 *
 * Left out: a line automatic ordering owns. Store, packs and cost are the weekly buy list's own, so the cart and the
 * alert never disagree. A line with no price is still listed, unpriced.
 */
const db = require('../../models/db');
const { convertInventoryQuantity, normalizeInventoryUnit } = require('../inventory-units');
const { orderAmountText, unitLabel } = require('../inventory-order-sizes');
const { orderStateFor } = require('../inventory-restock-queue');
const { buildWeeklyBuyList, lowItem, readPlanProducts } = require('./weekly-buy-list');
const { buildLowStock } = require('./low-stock-list');
const { DISPATCHABLE_SOURCES } = require('./order-dispatch');

const MAX_COUNT = 500; // the Order screen's own limit for the office
const OFFICE = { isAdmin: true, actorId: null };
const webLink = (url) => (/^https?:\/\/[^\s]+$/i.test(String(url || '').trim()) ? String(url).trim() : null);
const siteLink = (site) => webLink(site) || (/^[\w-]+(\.[\w-]+)+(\/\S*)?$/.test(String(site || '').trim()) ? `https://${String(site).trim()}` : null);

function inStockUnit(quantity, unit, stockUnit) {
  if (!unit || normalizeInventoryUnit(unit) === normalizeInventoryUnit(stockUnit)) return quantity;
  return convertInventoryQuantity(quantity, unit, stockUnit);
}

// The store of the price row the buy list picked, else the store set on the product.
const storeIdOf = (product) => product?.picked?.row?.vendor_id || product?.catalogRow?.auto_reorder_vendor_id || null;

async function readStores(products) {
  const ids = [...new Set([...products.values()].map(storeIdOf).filter(Boolean))];
  const rows = ids.length ? await db('vendors').whereIn('id', ids).select('id', 'name', 'website') : [];
  return new Map(rows.map((row) => [String(row.id), { id: String(row.id), name: row.name, website: siteLink(row.website) }]));
}

function cartLine(row, { product, order, store }) {
  const quantity = Number(row.requested_quantity);
  const amount = product && quantity > 0 ? inStockUnit(quantity, row.unit, product.unit) : null;
  // The summer fertilizer hold is for automatic buying: a line a person asked for keeps its price.
  const cost = amount > 0 ? lowItem({ product: { ...product, hold: false }, need: amount, short: amount, size: order?.orderSize }).estCostCents : null;
  return {
    requestId: row.id, productId: String(row.product_id), name: row.name, order: order || null, store,
    quantity, amountText: orderAmountText(row.requested_quantity, row.unit, row),
    costCents: cost, plusShipping: Boolean(cost != null && product.plusShipping),
    url: webLink(product?.picked?.row?.vendor_product_url),
  };
}

/** Cart lines for the requests in `query` (product_restock_requests as prr), oldest first. */
async function readCartLines(query, { now = new Date(), viewer = OFFICE } = {}) {
  const rows = await query.clone().clearSelect()
    .join('products_catalog as pc', 'pc.id', 'prr.product_id')
    .orderBy('prr.created_at')
    .select('prr.id', 'prr.product_id', 'prr.requested_quantity', 'prr.unit', 'pc.inventory_unit', 'pc.container_size',
      db.raw("coalesce(nullif(pc.display_name, ''), pc.name) as name"));
  const ids = [...new Set(rows.map((row) => String(row.product_id)))];
  if (!ids.length) return [];
  const [products, orders] = await Promise.all([readPlanProducts({ ids, now }), orderStateFor(ids, viewer)]);
  const stores = await readStores(products);
  return rows.map((row) => {
    const product = products.get(String(row.product_id));
    return cartLine(row, { product, order: orders.get(String(row.product_id)), store: stores.get(String(storeIdOf(product))) || null });
  });
}

/** The office's own open lines (`query`: product_restock_requests as prr). */
const officeOpen = (query) => query
  .where('prr.status', 'open')
  // A technician's cart is theirs until they ask, and then it waits under its own Approve.
  .where((q) => q.whereNull('prr.source').orWhereNotIn('prr.source', [...DISPATCHABLE_SOURCES, 'tech_cart']))
  .whereNotExists(db('vendor_orders as vo').whereRaw('vo.restock_request_id = prr.id').select(db.raw('1')));

async function buildOrderCart({ now = new Date() } = {}) {
  return { readAt: now.toISOString(), lines: await readCartLines(officeOpen(db('product_restock_requests as prr')), { now }) };
}

const amount = (n, unit) => `${Number(Number(n).toFixed(2))} ${unitLabel(unit)}`;
const noteOf = (item) => {
  if (!(item.onHand > 0)) return 'Out of stock';
  return item.why || !(item.shortQty > 0) ? `${amount(item.onHand, item.unit)} left` : `${amount(item.onHand, item.unit)} left, this week needs ${amount(item.needQty, item.unit)}`;
};

// The week's lists are per technician; the cart buys once, so what each list buys of a product adds up.
function suggestedItems(groups) {
  const merged = new Map();
  for (const item of groups.flatMap((group) => group.items).filter((i) => i.packs !== 0 && i.buyQty > 0)) {
    const had = merged.get(String(item.productId));
    merged.set(String(item.productId), had ? { ...had, shortQty: had.shortQty + item.shortQty, buyQty: had.buyQty + item.buyQty, needQty: had.needQty + item.needQty } : item);
  }
  return [...merged.values()];
}

/**
 * What else to buy: everything the weekly alert counts, with how many containers. `order` says when it is on the list
 * already; the cart leaves those out, and offers one again when its line is taken off.
 */
async function buildCartSuggestions({ now = new Date() } = {}) {
  const readAt = now.toISOString();
  const list = await buildWeeklyBuyList({ now });
  const { lowStock } = await buildLowStock({ now, list });
  const items = suggestedItems([...list.technicians, list.unassigned, lowStock]);
  const ids = items.map((item) => String(item.productId));
  const orders = await orderStateFor(ids, OFFICE);
  const low = items.filter((item) => orders.get(String(item.productId))?.orderSize).map((item) => {
    const order = orders.get(String(item.productId));
    const count = Math.max(1, Math.ceil(item.buyQty / order.orderSize.amountPerUnit - 1e-6));
    return { productId: String(item.productId), name: item.name, note: noteOf(item), out: !(item.onHand > 0), count: Math.min(MAX_COUNT, count), order };
  });
  return { readAt, low: low.sort((a, b) => Number(b.out) - Number(a.out) || a.name.localeCompare(b.name)) };
}

module.exports = { readCartLines, siteLink, officeOpen, buildOrderCart, buildCartSuggestions, suggestedItems };
