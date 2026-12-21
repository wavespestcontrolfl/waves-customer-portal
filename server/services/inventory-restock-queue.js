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

const { buildSizeOptions, loadVerifiedPackSizes } = require('./inventory-order-sizes');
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
  const row = await whereActiveRestock(query, hasOrders).countDistinct('prr.id as count').first();
  return Number(row?.count || 0);
}

function applyRestockQueueFilters(query, { status, hasOrders, requestId, productId, createdBy }) {
  let next = query;
  if (status === 'active') next = whereActiveRestock(next, hasOrders);
  else if (status !== 'all') next = next.whereIn('prr.status', [status]);
  if (requestId) next = next.where('prr.id', requestId);
  if (productId) next = next.where('prr.product_id', productId);
  if (createdBy !== undefined) {
    next = next.where('prr.created_by', UUID_RE.test(String(createdBy || '')) ? createdBy : ZERO_UUID);
  }
  return next;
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
    // Technicians see the order outcome (placed / needs review), never the
    // spend: a single-product order total IS the unit cost — owner-only,
    // like every other cost field on this router (Codex r1 P2).
    return {
      requests: rows.map((row) => ({
        id: row.id,
        productId: row.product_id,
        productName: row.product_name,
        productCategory: row.product_category,
        status: row.status,
        priority: row.priority,
        requestedQuantity: row.requested_quantity != null ? Number(row.requested_quantity) : null,
        unit: row.unit,
        currentStock: row.current_stock != null ? Number(row.current_stock) : null,
        liveStock: row.inventory_on_hand != null ? Number(row.inventory_on_hand) : null,
        inventoryUnit: row.inventory_unit,
        targetStock: row.target_stock != null ? Number(row.target_stock) : null,
        vendor: officeDetail ? (row.vendor || row.best_vendor || null) : null,
        // Auto-reorder requests carry the vendor SKU + product URL in
        // metadata; the tab renders them as the order link (Codex r3 P2).
        vendorSku: officeDetail ? (restockMeta(row.metadata).vendorSku || null) : null,
        vendorProductUrl: officeDetail ? (restockMeta(row.metadata).vendorProductUrl || null) : null,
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

function firstNameOnly(name) {
  const first = String(name || '').trim().split(/\s+/).filter(Boolean)[0];
  return first || null;
}

function pickLiveRequest(rows, actorId) {
  if (!rows || !rows.length) return null;
  if (actorId) {
    const own = rows.find((r) => r.created_by === actorId);
    if (own) return own;
  }
  return rows[0];
}

function summarizeActiveRequest(row, { isAdmin, actorId }) {
  if (!row) return null;
  const isOwn = Boolean(actorId) && row.created_by === actorId;
  if (!isAdmin) {
    return {
      id: isOwn ? row.id : null,
      status: row.status,
      label: isOwn ? 'Asked by you' : 'On the list',
      isOwn,
    };
  }
  const isTechAsk = row.source === 'tech_order_ask' || row.creator_role === 'technician';
  const firstName = firstNameOnly(row.created_by_name);
  const label = isTechAsk ? (firstName ? `Asked by ${firstName}` : 'Asked by tech') : 'On the list';
  return { id: row.id, status: row.status, label, isOwn };
}

function lowStockRatio(onHand, threshold) {
  if (threshold > 0) return onHand / threshold;
  return onHand <= 0 ? -1e9 + onHand : 0;
}

async function loadOrderProductMetadata(productIds) {
  if (!productIds.length) return { packSizes: {}, lastCountedMap: {}, liveRequestsByProduct: {} };
  const [packSizes, countRows, liveRows] = await Promise.all([
    loadVerifiedPackSizes(db, productIds),
    db.schema.hasTable('product_inventory_movements').then((ok) => (ok
      ? db('product_inventory_movements')
        .whereIn('product_id', productIds)
        .where({ movement_type: 'correction' })
        .groupBy('product_id')
        .select('product_id', db.raw('MAX(created_at) as last_counted_at'))
      : [])),
    db.schema.hasTable('product_restock_requests').then((ok) => (ok
      ? db('product_restock_requests as prr')
        .leftJoin('technicians as t', 't.id', 'prr.created_by')
        .whereIn('prr.product_id', productIds)
        .whereIn('prr.status', ['open', 'ordered'])
        .orderBy('prr.created_at', 'asc')
        .select('prr.id', 'prr.product_id', 'prr.status', 'prr.source', 'prr.created_by', 'prr.created_by_name', 't.role as creator_role')
      : [])),
  ]);
  const lastCountedMap = Object.fromEntries((countRows || []).map((r) => [r.product_id, r.last_counted_at]));
  const liveRequestsByProduct = {};
  for (const r of liveRows || []) {
    if (!liveRequestsByProduct[r.product_id]) liveRequestsByProduct[r.product_id] = [];
    liveRequestsByProduct[r.product_id].push(r);
  }
  return { packSizes, lastCountedMap, liveRequestsByProduct };
}

async function decorateOrderProducts(products, { isAdmin, actorId }) {
  if (!products.length) return [];
  const { packSizes, lastCountedMap, liveRequestsByProduct } = await loadOrderProductMetadata(products.map((p) => p.id));
  return products.map((product) => {
    const liveRow = pickLiveRequest(liveRequestsByProduct[product.id], actorId);
    return {
      id: product.id,
      name: product.name,
      category: product.category || null,
      inventoryOnHand: product.inventory_on_hand != null ? Number(product.inventory_on_hand) : null,
      lowStockThreshold: product.low_stock_threshold != null ? Number(product.low_stock_threshold) : null,
      inventoryUnit: product.inventory_unit || null,
      lastCountedAt: lastCountedMap[product.id] || null,
      sizeOptions: buildSizeOptions(product, packSizes[product.id] || null),
      activeRequest: summarizeActiveRequest(liveRow, { isAdmin, actorId }),
    };
  });
}

// Active products with a low limit and on-hand at or under it, for the Order screen's "Low now" card.
// Products that already have an open/ordered request sink to the bottom; others sort by stock ratio ascending.
// Zero prices, vendor names, SKUs, or cost fields.
async function listLowStockForOrder({ isAdmin = true, actorId = null } = {}) {
  let query = db('products_catalog')
    .where(function activeProducts() { this.where({ active: true }).orWhereNull('active'); })
    .whereNotNull('low_stock_threshold')
    .whereNotNull('inventory_on_hand')
    .whereRaw('inventory_on_hand <= low_stock_threshold')
    .select('id', 'name', 'category', 'inventory_on_hand', 'low_stock_threshold', 'inventory_unit', 'container_size')
    .orderBy('name', 'asc')
    .limit(100);
  if (!isAdmin) query = query.where('tech_selectable', true);
  const items = await decorateOrderProducts(await query, { isAdmin, actorId });
  items.sort((a, b) => {
    const aListed = a.activeRequest ? 1 : 0;
    const bListed = b.activeRequest ? 1 : 0;
    if (aListed !== bListed) return aListed - bListed;
    const aRatio = lowStockRatio(a.inventoryOnHand ?? 0, a.lowStockThreshold ?? 0);
    const bRatio = lowStockRatio(b.inventoryOnHand ?? 0, b.lowStockThreshold ?? 0);
    if (aRatio !== bRatio) return aRatio - bRatio;
    return String(a.name || '').localeCompare(String(b.name || ''));
  });
  return items;
}

// Strictly allow-listed catalog search for the Order screen's "Ask for another product" box.
// Filters active + (for technicians) tech_selectable, caps limit <= 15, and strips all pricing/vendor fields.
async function searchProductsForOrder({ search = '', limit = 12, isAdmin = false, actorId = null } = {}) {
  const words = String(search || '').trim().split(/\s+/).filter(Boolean).slice(0, 6);
  if (!words.length) return { products: [] };
  const safeLimit = Math.max(1, Math.min(15, parseInt(limit, 10) || 12));
  let query = db('products_catalog')
    .where(function activeProducts() { this.where({ active: true }).orWhereNull('active'); })
    .select('id', 'name', 'category', 'inventory_on_hand', 'low_stock_threshold', 'inventory_unit', 'container_size')
    .orderByRaw('CASE WHEN name ILIKE ? THEN 0 ELSE 1 END', [`%${words.join(' ')}%`])
    .orderBy('name', 'asc')
    .limit(safeLimit);
  if (!isAdmin) query = query.where('tech_selectable', true);
  for (const word of words) {
    const like = `%${word}%`;
    query = query.where(function matchWord() {
      this.whereILike('name', like)
        .orWhereILike('common_name', like)
        .orWhereILike('category', like)
        .orWhereILike('active_ingredient', like);
    });
  }
  return { products: await decorateOrderProducts(await query, { isAdmin, actorId }) };
}

module.exports = {
  countActiveRestockRequests,
  listRestockRequests,
  listLowStockForOrder,
  searchProductsForOrder,
  restockMeta,
};
