/**
 * procurement/order-cart.js — the office's cart (owner 2026-12-23): the open lines of the one order list, each with the
 * store to buy it from and about what it costs, and what else is low. READ ONLY: lines are added, changed and marked
 * bought through the restock-request routes, and sent to the store by tech-cart.js; nothing here orders anything.
 *
 * Left out: a line automatic ordering owns. Store, packs and cost are the weekly buy list's own, so the cart and the
 * alert never disagree. A line with no price is still listed, unpriced.
 */
const { randomUUID } = require('crypto');
const db = require('../../models/db');
const { convertInventoryQuantity, normalizeInventoryUnit } = require('../inventory-units');
const { orderAmountText, unitLabel } = require('../inventory-order-sizes');
const { orderStateFor } = require('../inventory-restock-queue');
const { buildWeeklyBuyList, lowItem, readPlanProducts } = require('./weekly-buy-list');
const { buildLowStock } = require('./low-stock-list');
const { addSaleWaits, waitText } = require('./sale-days');
const { readUsualOrder } = require('./usual-order');
const { DISPATCHABLE_SOURCES } = require('./order-dispatch');
const { LOOKAHEAD_DAYS, stockChangeMark } = require('./stock-outlook');
const { heldSnapshot } = require('./held-snapshot');
const { servicesForProducts } = require('../product-services');
const { etDateString, addETDays } = require('../../utils/datetime-et');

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

// Stores a technician can walk into on the way. The rest ship, so a product from them is never a stop.
const COUNTER_STORE = /^(siteone|home depot|the home depot|lowe'?s|ace hardware|harbor freight|walmart|tractor supply)\b/i;
const isCounterStore = (name) => COUNTER_STORE.test(name || '');

/** Product id -> the counter store it is bought at ({ name, website }), only where it has one. No price. */
async function counterStoresFor(ids, { now = new Date() } = {}) {
  if (!ids.length) return new Map();
  const products = await readPlanProducts({ ids, now, deals: false });
  const stores = await readStores(products);
  const pairs = ids.map((id) => [id, stores.get(String(storeIdOf(products.get(String(id)))))]).filter(([, store]) => isCounterStore(store?.name));
  return new Map(pairs.map(([id, { name, website }]) => [id, { name, website }]));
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
  return linesFor(rows, { now, viewer });
}

/** The lines for `rows` ({ id, product_id, requested_quantity, unit, name }), one that is not saved yet too (quick-order.js). */
async function linesFor(rows, { now = new Date(), viewer = OFFICE } = {}) {
  const ids = [...new Set(rows.map((row) => String(row.product_id)))];
  if (!ids.length) return [];
  const [products, orders] = await Promise.all([readPlanProducts({ ids, now, deals: false }), orderStateFor(ids, viewer)]);
  const stores = await readStores(products);
  return rows.map((row) => {
    const product = products.get(String(row.product_id));
    return cartLine(row, { product, order: orders.get(String(row.product_id)), store: stores.get(String(storeIdOf(product))) || null });
  });
}

/** The office's own open lines (`query`: product_restock_requests as prr). */
const officeOpen = (query) => query
  .where('prr.status', 'open')
  .whereRaw("prr.metadata->'quick' IS NULL") // on its way already (quick-order.js)
  // A technician's cart is theirs until they ask, and then it waits under its own Approve.
  .where((q) => q.whereNull('prr.source').orWhereNotIn('prr.source', [...DISPATCHABLE_SOURCES, 'tech_cart']))
  .whereNotExists(db('vendor_orders as vo').whereRaw('vo.restock_request_id = prr.id').select(db.raw('1')));

async function buildOrderCart({ now = new Date() } = {}) {
  return { readAt: now.toISOString(), lines: await readCartLines(officeOpen(db('product_restock_requests as prr')), { now }) };
}

const amount = (n, unit) => `${Number(Number(n).toFixed(2))} ${unitLabel(unit)}`;
// What booked visits still lack once each list has had its share of the stock and what is on its way. The low-stock list's own
// shortage is its reorder mark, not a visit.
const visitGap = (item) => (item.reasons?.includes('low_stock') ? Math.max(0, item.needQty - item.onHand - (item.onOrder || 0)) : item.shortQty);
// Booked visits take more than there is and what is on its way. Anything else is only running low.
const forVisits = (item) => item.visitShort > 0;
const stockNote = (item) => {
  const where = item.truck ? ` on ${item.truck}'s truck` : '';
  const left = item.onHand > 0 ? `${amount(item.onHand, item.unit)} left${where}` : item.truck ? `None${where}` : 'Out of stock';
  // The visits have taken all there is and is coming, so what they need is that and the gap: a list with enough is not in `needQty`.
  // With two trucks a list's `needQty` is all of its visits' need, and what no truck was named for may cover part of it.
  const need = item.perTruck ? item.needQty : item.onHand + (item.onOrder || 0) + item.visitShort;
  return forVisits(item) ? `${left}, booked visits need ${amount(need, item.unit)}` : left;
};

const moveNote = ({ move, unit, shortQty }) => move && (move.untilOrder || move.quantity < shortQty ? `${move.from} has ${amount(move.spare, unit)} to spare` : `or move ${amount(move.quantity, unit)} from ${move.from}`);
const noteOf = (item) => [stockNote(item), moveNote(item), waitText(item.waitFor)].filter(Boolean).join(', ');

// Two lists short of one product. With two trucks the row is then about all there is and all that is needed, a list with enough too.
const bothLists = (had, item) => (had.perTruck
  ? { truck: null, onHand: had.companyOnHand, needQty: had.companyNeed, move: had.move || item.move }
  : { needQty: had.needQty + item.needQty });

// The week's lists are per technician; the cart buys once, so what each list buys of a product adds up.
function suggestedItems(groups) {
  const merged = new Map();
  for (const item of groups.flatMap((group) => group.items).filter((i) => i.packs !== 0 && i.buyQty > 0).map((i) => ({ ...i, perTruck: i.truck !== undefined, visitShort: visitGap(i) }))) {
    const had = merged.get(String(item.productId));
    merged.set(String(item.productId), had ? { ...had, ...bothLists(had, item), shortQty: had.shortQty + item.shortQty, buyQty: had.buyQty + item.buyQty, visitShort: had.visitShort + item.visitShort } : item);
  }
  return [...merged.values()];
}

async function withServices(items) {
  const services = await servicesForProducts(items.map((item) => item.productId));
  return items.map((item) => ({ ...item, services: services.get(String(item.productId)) || null }));
}

async function readSuggestedItems(now) {
  const list = await buildWeeklyBuyList({ now });
  const { lowStock, needs, candidates } = await buildLowStock({ now, list });
  return { items: await withServices(suggestedItems([...list.technicians, list.unassigned, lowStock])), needs, candidates, mark: randomUUID() };
}

// What takes much longer and the list does not wait for: which products can wait for a sale, and the week's usual SiteOne order.
async function readExtras({ needs, candidates, mark }, now) {
  const judged = candidates.map((c) => ({ ...c, item: { ...c.item } }));
  await addSaleWaits(judged, { now });
  const waits = new Map(judged.filter(({ item }) => item.waitFor).map(({ item }) => [String(item.productId), item.waitFor]));
  return { mark, waits, usual: await withServices(await readUsualOrder({ now, needs })) };
}

// One row a product. What booked visits need stays under that, and one that can wait stays with what is running low; any other
// low product we usually buy joins the usual order, at the larger amount.
function withExtras({ items, mark }, extras) {
  const usual = new Map((extras?.usual || []).map((item) => [String(item.productId), item]));
  const waits = extras?.mark === mark ? extras.waits : new Map(); // advice worked out for an older stock count is not shown
  const low = items.map((item) => {
    const id = String(item.productId);
    const due = usual.get(id);
    usual.delete(id);
    if (forVisits(item)) return item;
    if (waits.has(id)) return { ...item, waitFor: waits.get(id) };
    return due ? { ...item, usual: true, buyQty: Math.max(item.buyQty, due.buyQty) } : item;
  });
  return [...low, ...usual.values()];
}

// Changes with the day, stock and orders, a product's own settings, and any booking or add-on in the days the two lists plan.
async function suggestionsMark(now) {
  const days = [etDateString(now), etDateString(addETDays(now, LOOKAHEAD_DAYS - 1))];
  const [stock, catalog, visits, addons] = await Promise.all([
    stockChangeMark(),
    db('products_catalog').first(db.raw('count(*) as n'), db.raw('max(updated_at)::text as at')),
    db('scheduled_services').whereBetween('scheduled_date', days).first(db.raw(
      "md5(string_agg(concat_ws('|', id, scheduled_date, window_start, status, technician_id, customer_id, property_id, service_id, service_type, service_key_snapshot), ',' order by id)) as mark",
    )),
    db('scheduled_service_addons as a').join('scheduled_services as ss', 'ss.id', 'a.scheduled_service_id').whereBetween('ss.scheduled_date', days).first(db.raw(
      "md5(string_agg(concat_ws('|', a.id, a.service_id, a.service_name), ',' order by a.id)) as mark",
    )),
  ]);
  return [days[0], stock, `${catalog.n}@${catalog.at}`, visits.mark, addons.mark].join('|');
}

// A usual product that is not low has no count to show.
const rowState = (item) => ({ usual: Boolean(item.usual), ...(item.onHand == null ? { note: item.note, forVisits: false, out: false } : { note: noteOf(item), forVisits: forVisits(item), out: !(item.onHand > 0) }) });

const readHeldItems = heldSnapshot('cart-suggestions');
const readHeldExtras = heldSnapshot('cart-extras');

/**
 * What else to buy: everything the weekly alert counts and the week's usual SiteOne order (usual-order.js), with how many containers. `order` says when it is on the list
 * already; the cart leaves those out, and offers one again when its line is taken off. Planning the visits takes seconds,
 * so the items are the last ones worked out (only the first reader waits, and never for the extras) and `refreshing` says newer ones are coming.
 * `order` is always read live.
 */
async function currentCartSuggestions({ now = new Date() } = {}) {
  const readAt = now.toISOString();
  const { value, running } = await readHeldItems({ build: () => readSuggestedItems(now), readMark: () => suggestionsMark(now), nowMs: now.getTime() });
  const base = value || await running;
  if (!base) throw new Error('The low stock list could not be worked out');
  const extras = await readHeldExtras({ build: () => readExtras(base, now), readMark: async () => base.mark, nowMs: now.getTime() });
  const items = withExtras(base, extras.value);
  const ids = items.map((item) => String(item.productId));
  const orders = await orderStateFor(ids, OFFICE);
  const low = items.filter((item) => orders.get(String(item.productId))?.orderSize).map((item) => {
    const order = orders.get(String(item.productId));
    const count = Math.max(1, Math.ceil(item.buyQty / order.orderSize.amountPerUnit - 1e-6));
    return { productId: String(item.productId), name: item.name, ...rowState(item), services: item.services, count: Math.min(MAX_COUNT, count), order };
  });
  return { readAt, refreshing: Boolean((value && running) || extras.running), low: low.sort((a, b) => Number(b.out) - Number(a.out) || a.name.localeCompare(b.name)) };
}

module.exports = { counterStoresFor, isCounterStore, readCartLines, linesFor, siteLink, officeOpen, buildOrderCart, currentCartSuggestions, suggestedItems, withExtras, forVisits, noteOf };
