/** Shared restock queue and provider-state projection. Owner spend remains server-selected. */
const db = require('../models/db');

function restockMeta(raw) {
  if (!raw) return {};
  if (typeof raw !== 'string') return raw;
  try { return JSON.parse(raw) || {}; } catch { return {}; }
}

// officeDetail (owner 2026-10-03, "narrow"): the vendor, its SKU and order
// link, and the customer a job-card request came from are the office's. A
// technician's list (officeDetail false) carries the product, the stock and
// the request state only.

// The active queue: open and ordered requests, plus a received request whose
// automatic order landed after that receipt (evidence.landedAfterReceive): it
// still needs the second Receive or a revoke, and its bell links here (Codex
// r29 P2). The Restock badge counts the same rows (countActiveRestockRequests).
function whereActiveRestock(query, hasOrders) {
  if (!hasOrders) return query.whereIn('prr.status', ['open', 'ordered']);
  // A cancelled request whose automatic order may be out still blocks the product's next claim: it stays listed so
  // Record vendor cancellation can clear it (the one outstanding-order rule, order-dispatch.js).
  const { maybePlacedSql } = require('./procurement/order-dispatch');
  return query.where((q) => q.whereIn('prr.status', ['open', 'ordered'])
    .orWhereRaw("(prr.status = 'received' AND NULLIF(vo.evidence->>'landedAfterReceive', '') IS NOT NULL)")
    .orWhereRaw(`(prr.status = 'cancelled' AND NULLIF(vo.evidence->>'revokedAt', '') IS NULL AND ${maybePlacedSql('vo')})`));
}

const { productRateUnit } = require('./inventory-units');
const { buildOrderSize, loadVerifiedPackSizes, orderAmountText } = require('./inventory-order-sizes');
const { loadVendorListings, orderLinkFields } = require('./vendor-order-links');
const { LIVE_RESTOCK_STATUSES, SOURCE_TECH_CART, exceptDrafts } = require('./procurement/live-restock-request');
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ZERO_UUID = '00000000-0000-0000-0000-000000000000';

// The Restock badge: how many requests the active queue lists, so the badge
// never reads 0 while the tab still shows work (metrics audit 2026-11-01).
// For technicians (`createdBy !== undefined`), counts only their own asks so
// the Order tab badge matches "My asks".
async function countActiveRestockRequests({ createdBy } = {}) {
  if (!(await db.schema.hasTable('product_restock_requests'))) return 0;
  const hasOrders = await db.schema.hasTable('vendor_orders');
  const query = db('product_restock_requests as prr')
    .modify((q) => { if (hasOrders) q.leftJoin('vendor_orders as vo', 'vo.restock_request_id', 'prr.id'); });
  if (createdBy !== undefined) {
    query.where('prr.created_by', UUID_RE.test(String(createdBy || '')) ? createdBy : ZERO_UUID);
  }
  const row = await whereActiveRestock(exceptDrafts(query, 'prr.'), hasOrders).countDistinct('prr.id as count').first();
  return Number(row?.count || 0);
}

function applyRestockQueueFilters(query, { status, hasOrders, requestId, productId, createdBy }) {
  let next = exceptDrafts(query, 'prr.'); // a line still in a technician's cart is nobody's request yet
  if (status === 'active') next = whereActiveRestock(next, hasOrders);
  else if (status !== 'all') next = next.whereIn('prr.status', [status]);
  if (requestId) next = next.where('prr.id', requestId);
  if (productId) next = next.where('prr.product_id', productId);
  if (createdBy !== undefined) {
    next = next.where('prr.created_by', UUID_RE.test(String(createdBy || '')) ? createdBy : ZERO_UUID);
  }
  return next;
}

const shownVendor = (row) => row.vendor || row.best_vendor || null;
const NO_ORDER_LINKS = { vendorSku: null, vendorProductUrl: null, vendorSearchUrl: null };

// The office's part number and link for each listed line, always the shown vendor's own.
async function officeOrderLinks(rows) {
  const listingFor = await loadVendorListings(rows.map((row) => ({ productId: row.product_id, vendor: shownVendor(row) })));
  return (row) => orderLinkFields({
    vendor: shownVendor(row), name: row.product_name, saved: restockMeta(row.metadata),
    listing: listingFor({ productId: row.product_id, vendor: shownVendor(row) }),
  });
}

// What a request says of the stock: the company's, or a technician's own truck's once there are two.
async function requestStock(rows, { officeDetail, createdBy }) {
  const number = (n) => (n != null ? Number(n) : null);
  const products = rows.map((row) => ({ id: row.product_id, name: row.product_name, inventory_unit: row.inventory_unit, inventory_on_hand: row.inventory_on_hand }));
  const own = officeDetail ? null : await require('./truck-limits').ownTruck(createdBy, products);
  if (own) return (row) => ({ currentStock: null, liveStock: own.get(row.product_id).amount, targetStock: null });
  return (row) => ({ currentStock: number(row.current_stock), liveStock: number(row.inventory_on_hand), targetStock: number(row.target_stock) });
}

async function listRestockRequests({ status = 'active', limit = 100, showSpend = false, officeDetail = true, requestId, productId, createdBy } = {}) {
    if (requestId && require('joi').string().guid().validate(requestId).error) throw Object.assign(new Error('Invalid restock request id'), { statusCode: 400, isOperational: true });
    if (productId && require('joi').string().guid().validate(productId).error) throw Object.assign(new Error('Invalid product id'), { statusCode: 400, isOperational: true });
    if (!(await db.schema.hasTable('product_restock_requests'))) {
      return { requests: [] };
    }
    status = String(status).toLowerCase();
    if (!['open', 'ordered', 'active', 'received', 'cancelled', 'all'].includes(status)) throw Object.assign(new Error('Invalid request status'), { statusCode: 400, isOperational: true });
    // vendor_orders (PR 2 ledger) is one row per request at most; absent
    // table (older schema) → no order columns.
    const hasOrders = await db.schema.hasTable('vendor_orders');
    let query = db('product_restock_requests as prr')
      .leftJoin('products_catalog as pc', 'prr.product_id', 'pc.id')
      .leftJoin('scheduled_services as ss', 'prr.scheduled_service_id', 'ss.id')
      .leftJoin('customers as c', 'prr.customer_id', 'c.id')
      .select(
        'prr.*',
        'pc.name as product_name',
        db.raw("coalesce(nullif(pc.display_name, ''), pc.name) as short_name"),
        'pc.container_size',
        'pc.category as product_category',
        'pc.inventory_on_hand',
        'pc.inventory_unit',
        'pc.best_vendor',
        'ss.scheduled_date',
        'ss.service_type',
        'c.first_name',
        'c.last_name',
        'c.address_line1',
        'c.city',
        ...(hasOrders ? ['vo.id as order_id', 'vo.updated_at as order_updated_at', 'vo.status as order_status', 'vo.external_order_number as order_number', 'vo.amount_cents as order_amount_cents', 'vo.error as order_error', 'vo.placed_at as order_placed_at', 'vo.adapter as order_adapter', db.raw("vo.evidence->>'revokedAt' as order_revoked_at"), db.raw("vo.evidence->>'landedAfterReceive' as order_landed_after_receive"), db.raw("vo.request_payload->>'orderedQuantity' as order_ordered_quantity")] : []),
      )
      .modify((q) => { if (hasOrders) q.leftJoin('vendor_orders as vo', 'vo.restock_request_id', 'prr.id'); })
      .orderByRaw("case prr.priority when 'urgent' then 0 when 'high' then 1 when 'normal' then 2 else 3 end")
      .orderByRaw('prr.needed_by asc nulls last')
      .orderBy('prr.created_at', 'desc')
      .limit(Math.max(1, Math.min(200, Number(limit) || 100)));
    query = applyRestockQueueFilters(query, { status, hasOrders, requestId, productId, createdBy });
    const rows = await query;
    const stockFor = await requestStock(rows, { officeDetail, createdBy });
    const linksFor = officeDetail ? await officeOrderLinks(rows) : () => NO_ORDER_LINKS;
    // Technicians see the order outcome (placed / needs review), never the
    // spend: a single-product order total IS the unit cost — owner-only,
    // like every other cost field on this router (Codex r1 P2).
    return {
      requests: rows.map((row) => ({
        id: row.id,
        productId: row.product_id,
        productName: row.product_name,
        shortName: row.short_name,
        productCategory: row.product_category,
        status: row.status,
        priority: row.priority,
        requestedQuantity: row.requested_quantity != null ? Number(row.requested_quantity) : null,
        unit: row.unit,
        amountText: orderAmountText(row.requested_quantity, row.unit, row),
        boughtAt: boughtAt(row),
        closedAt: row.closed_at,
        cameIn: cameIn(row),
        ...stockFor(row),
        inventoryUnit: row.inventory_unit,
        vendor: officeDetail ? shownVendor(row) : null,
        // vendorSku, vendorProductUrl, and vendorSearchUrl when no product page is saved (vendor-order-links.js).
        ...linksFor(row),
        // Automatic order outcome (null = never dispatched): placing | placed
        // | failed | needs_review, with the vendor number, total and the
        // parked reason so the tab explains why a request still needs a hand.
        order: hasOrders ? restockOrderView(row, showSpend, officeDetail) : null,
        neededBy: row.needed_by,
        reason: row.reason,
        source: row.source,
        scheduledServiceId: row.scheduled_service_id,
        scheduledDate: row.scheduled_date,
        serviceType: row.service_type,
        customerName: officeDetail ? (`${row.first_name || ''} ${row.last_name || ''}`.trim() || null) : null,
        address: officeDetail ? row.address_line1 : null,
        city: officeDetail ? row.city : null,
        createdByName: row.created_by_name,
        createdAt: row.created_at,
      })),
    };
}

// When a person marked the request bought (the Order screen's "Bought" button).
function boughtAt(row) {
  const last = restockMeta(row.metadata).lastManualAction;
  return row.status === 'ordered' && last?.action === 'mark_ordered' ? last.recordedAt : null;
}

// Part of a line came in on an invoice, or all of it on the day it was asked for (order-list-close.js).
function cameIn(row) {
  const receipt = restockMeta(row.metadata).cameIn;
  if (!receipt || !LIVE_RESTOCK_STATUSES.includes(row.status)) return null;
  return { amountText: orderAmountText(receipt.quantity, receipt.unit, row), on: receipt.on, enough: receipt.enough === true };
}

function restockOrderView(row, showSpend, officeDetail = true) {
  if (!row.order_status) return null;
  return {
    // The ledger row and its last write, which "Record vendor cancellation"
    // sends back so the server refuses an order that changed since the tab
    // loaded (services/procurement/order-revoke.js). Office detail, like the
    // action itself.
    id: officeDetail ? row.order_id || null : null,
    version: officeDetail ? require('./procurement/order-revoke').versionOf({ updated_at: row.order_updated_at }) : null,
    status: row.order_status,
    // The adapter key names the vendor (siteone, …) and the order number is
    // the vendor's: both are office detail (Codex #5847 r1).
    adapter: officeDetail ? row.order_adapter : null,
    externalOrderNumber: officeDetail ? (row.order_number || null) : null,
    amountCents: showSpend && row.order_amount_cents != null ? Number(row.order_amount_cents) : null,
    // The parked message can quote the total (cap wording): techs get the
    // reason code only.
    error: !row.order_error ? null : showSpend ? row.order_error : String(row.order_error).split(':')[0],
    placedAt: row.order_placed_at || null,
    // An order that may exist (the one outstanding-order rule): the tab offers Record vendor cancellation for it.
    outstanding: !row.order_revoked_at && require('./procurement/order-dispatch').isMaybePlaced({ placed_at: row.order_placed_at, error: row.order_error }),
    revokedAt: row.order_revoked_at || null,
    // What the order actually bought, in the request's unit (packages round
    // up) — the tab's receive default; a revoked order is not what arrives.
    orderedQuantity: !row.order_revoked_at && require('./procurement/order-dispatch').isMaybePlaced({ placed_at: row.order_placed_at, error: row.order_error }) && row.order_ordered_quantity != null ? Number(row.order_ordered_quantity) : null,
    // The order landed after the request was received by hand: the tab
    // offers one more receive (the late order's own) on the received row.
    landedAfterReceive: !!row.order_landed_after_receive,
  };
}

// Active products for the Order screen, with no price, vendor or SKU. A technician sees only what technicians may pick.
function orderProducts(isAdmin) {
  const query = db('products_catalog as pc')
    .where(function activeProducts() { this.where('pc.active', true).orWhereNull('pc.active'); })
    .select('pc.id', 'pc.name', 'pc.display_name', 'pc.inventory_on_hand', 'pc.low_stock_threshold', 'pc.inventory_unit', 'pc.unit_weight_oz', 'pc.rate_unit', 'pc.default_unit', 'pc.container_size', 'pc.photo_s3_key');
  return isAdmin ? query : query.where('pc.tech_selectable', true);
}

// Why a product has no Add button: it is on the list already. A technician never learns who else asked.
function onListLabel(requests, { isAdmin, actorId }) {
  const request = requests.find((row) => row.created_by === actorId) || requests[0];
  if (!request) return null;
  if (request.source === 'cart_order' || request.quick) return request.status === 'ordered' ? 'Ordered' : 'Ordering';
  if (request.status === 'ordered') return 'Bought';
  if (!isAdmin) return request.created_by === actorId ? 'Asked' : 'On the list';
  if (request.source !== 'tech_order_ask') return 'On the list';
  return `Asked by ${String(request.created_by_name || '').trim().split(/\s+/)[0] || 'a tech'}`;
}

// The request the office can change from the schedule: open, the product's only one, in whole containers of today's size,
// and not automatic ordering's. The change itself is judged again by changeRestockCount.
function changeableRequest(requests, orderSize, { isAdmin, actorId }) {
  const [request] = requests;
  const { DISPATCHABLE_SOURCES } = require('./procurement/order-dispatch');
  // A technician changes only a line still in their own cart (tech-cart.js).
  const mayChange = isAdmin ? request?.source !== 'tech_cart' : request?.source === 'tech_cart' && request.created_by === actorId && !request.cart_state;
  if (!mayChange || requests.length !== 1 || request.status !== 'open' || request.quick || DISPATCHABLE_SOURCES.includes(request.source) || request.unit !== orderSize?.unit) return null;
  const quantity = Number(request.requested_quantity);
  const count = quantity / orderSize.amountPerUnit;
  return count >= 1 && Math.abs(count - Math.round(count)) < 0.001 ? { id: request.id, quantity, count: Math.round(count) } : null;
}

// Ordering state for the schedule's low-stock tiles, by product id. A product this viewer may not order is left out.
async function orderStateFor(productIds, viewer) {
  if (!productIds.length) return new Map();
  const cart = !viewer.isAdmin && require('../config/feature-gates').techCartOrdersLive();
  const products = await withRequests(await orderProducts(viewer.isAdmin).whereIn('pc.id', productIds), viewer);
  return new Map(await Promise.all(products.map(async ({ product, orderSize, requests }) => [String(product.id), {
    orderSize, onList: onListLabel(requests, viewer), request: changeableRequest(requests, orderSize, viewer),
    photoUrl: require('./product-thumbs').productThumb(product.name),
    ...(cart ? { cart } : {}),
  }])));
}

// Each product with its size and its live requests. A line someone else has not sent from their cart is not one yet.
async function withRequests(products, viewer) {
  if (!products.length) return [];
  const ids = products.map((product) => product.id);
  const [packSizes, live] = await Promise.all([
    loadVerifiedPackSizes(db, ids),
    db('product_restock_requests').whereIn('product_id', ids).whereIn('status', LIVE_RESTOCK_STATUSES).orderBy('created_at', 'asc')
      .select('product_id', 'status', 'source', 'created_by', 'created_by_name', 'id', 'requested_quantity', 'unit', db.raw("metadata->'cart'->>'state' as cart_state"), db.raw("metadata->'quick' IS NOT NULL as quick")),
  ]);
  return products.map((product) => ({
    product,
    orderSize: buildOrderSize(product, packSizes[product.id] || null),
    requests: live.filter((row) => row.product_id === product.id
      && (row.source !== SOURCE_TECH_CART || row.cart_state || row.created_by === viewer.actorId)),
  }));
}

function companyStock(product) {
  const onHand = product.inventory_on_hand != null ? Number(product.inventory_on_hand) : null;
  return { onHand, low: onHand != null && product.low_stock_threshold != null && onHand <= Number(product.low_stock_threshold) };
}

async function decorateOrderProducts(products, viewer) {
  // With two trucks a technician sees their own, never the company's count or the other truck's.
  const own = viewer.isAdmin ? null : await require('./truck-limits').ownTruck(viewer.actorId, products);
  return (await withRequests(products, viewer)).map(({ product, orderSize, requests }) => {
    const { onHand, low } = own ? { onHand: own.get(product.id).amount, low: own.get(product.id).low } : companyStock(product);
    return {
      id: product.id,
      name: product.display_name || product.name,
      inventoryOnHand: onHand,
      inventoryUnit: product.inventory_unit || null,
      unitWeightOz: product.unit_weight_oz != null ? Number(product.unit_weight_oz) : null,
      rateUnit: productRateUnit(product),
      low,
      orderSize,
      onList: onListLabel(requests, viewer),
    };
  });
}

// The products people usually need, most bought first: bought at least twice in 120 days, or low and used on a visit
// in the last 60. Buying history leads because the stock count can be wrong; a low product nobody uses stays out.
async function listUsualForOrder({ isAdmin = false, actorId = null } = {}) {
  const recent = db('product_inventory_movements as m').whereRaw("created_at > now() - interval '120 days'").groupBy('product_id')
    .select('product_id', db.raw("count(*) filter (where movement_type = 'restock') as buys"),
      db.raw(`count(*) filter (where movement_type = 'usage' and created_at > now() - interval '60 days' and ${require('./inventory-operations').notUndoneSql('m')}) as uses`))
    .as('recent');
  const own = isAdmin ? null : await require('./truck-limits').ownTruckIds(actorId);
  const isLow = own ? 'pc.id = any(?::uuid[])' : 'pc.inventory_on_hand <= pc.low_stock_threshold';
  const products = await orderProducts(isAdmin).join(recent, 'recent.product_id', 'pc.id')
    .whereRaw(`(recent.buys >= 2 or (recent.uses > 0 and ${isLow}))`, own ? [own.low] : [])
    .orderBy('recent.buys', 'desc').orderBy('recent.uses', 'desc').orderBy('pc.name').limit(12);
  const usual = await decorateOrderProducts(products, { isAdmin, actorId });
  // The office has the list itself right above; a technician must also see that someone else already asked.
  return isAdmin ? usual.filter((product) => !product.onList) : usual;
}

// The Order screen's search box: every word must match the product's name, category or active ingredient.
async function searchProductsForOrder({ search = '', isAdmin = false, actorId = null } = {}) {
  const words = String(search || '').trim().split(/\s+/).filter(Boolean).slice(0, 6);
  if (!words.length) return { products: [] };
  const query = orderProducts(isAdmin)
    .orderByRaw('CASE WHEN pc.name ILIKE ? THEN 0 ELSE 1 END', [`%${words.join(' ')}%`]).orderBy('pc.name').limit(12);
  for (const word of words) {
    query.where(function matchWord() {
      for (const column of ['pc.name', 'pc.display_name', 'pc.common_name', 'pc.category', 'pc.active_ingredient']) this.orWhereILike(column, `%${word}%`);
    });
  }
  return { products: await decorateOrderProducts(await query, { isAdmin, actorId }) };
}

module.exports = {
  whereActiveRestock,
  countActiveRestockRequests,
  listRestockRequests,
  listUsualForOrder,
  searchProductsForOrder,
  orderStateFor,
  restockMeta,
};
