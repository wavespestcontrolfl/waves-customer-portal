/**
 * procurement/low-stock-list.js — what is low that the week's booked visits did not already put on the buy list, and
 * which products cannot be judged (owner 2026-12-22: one alert, with how much to buy). READ ONLY.
 *
 * Low is stock-outlook's own rule (the next 7 days, recent use, what is left), for products we really use: needed in
 * the next 7 days, used or bought in the last year, or with a typed "Low at" number. A forgotten bottle stays out.
 * To buy = whole packs that bring stock plus what is on order back to the low level (or the 7-day need). Left out: a
 * product the week's list names, one whose order on its way covers it, one automatic ordering already handles (it has
 * its own alert), fertilizer held for the blackout, and a product marked "Don't restock" (no_restock) unless a booked visit needs it.
 */
const db = require('../../models/db');
const { buildOrderSize, loadVerifiedPackSizes, unitLabel } = require('../inventory-order-sizes');
const { buildStockOutlook, lowReason } = require('./stock-outlook');
const { lowItem, readPlanProducts, totalsOf } = require('./weekly-buy-list');
const { notUndoneSql } = require('../inventory-operations');
const { exceptDrafts } = require('./live-restock-request');
const { DISPATCHABLE_SOURCES } = require('./order-dispatch');

const amount = (n, unit) => `${Number(Number(n).toFixed(Number(n) < 1 ? 4 : 2))} ${unitLabel(unit)}`;

async function readUsedIds(knex) {
  const recent = (table) => knex(table).whereNotNull('product_id').whereRaw("created_at > now() - interval '1 year'").distinct('product_id');
  const rows = await Promise.all([
    recent('product_inventory_movements').whereIn('movement_type', ['usage', 'restock']).whereRaw(notUndoneSql('product_inventory_movements')),
    recent('service_products'),
  ]);
  return new Set(rows.flat().map((row) => String(row.product_id)));
}

// What stops a product from being judged or bought by the pack. A thing counted by the piece needs no container size.
function missingDetails(product, size) {
  const sized = size?.isPack || product.pack?.pack > 0 || product.countOrder || size?.unit === 'each';
  return [product.onHand == null && 'count', !size && 'unit', size && !sized && 'container size'].filter(Boolean);
}

// The buy line of one low product, or null when what is on order already covers it or it is held.
function lowLine({ product, entry, reason, size, asked }) {
  const target = reason === 'upcoming' ? entry.need : entry.lowAt;
  const short = target - Math.max(0, product.onHand) - product.onOrder;
  if (product.hold || short < 0 || (short === 0 && product.onOrder > 0)) return null;
  const why = [
    `${amount(product.onHand, product.unit)} left`,
    reason === 'upcoming' ? `next 7 days need ${amount(entry.need, product.unit)}` : `low at ${amount(entry.lowAt, product.unit)}`,
    product.onOrder > 0 && `already ordered ${amount(product.onOrder, product.unit)}`,
    asked && 'on the order list',
  ].filter(Boolean).join(', ');
  return { ...lowItem({ product, need: entry.need, short, size }), why };
}

/** { lowStock: a group for the alert ({ items, totals }), missing: [{ name, lacks }], needs: Map(product id -> the next 7 days' need),
 * candidates: what sale-days.js addSaleWaits judges } beside the week's `list`. */
async function buildLowStock({ knex = db, now = new Date(), list }) {
  const listed = new Set([...list.technicians, list.unassigned].flatMap((group) => group.items.map((item) => String(item.productId))));
  const [outlook, used, catalog] = await Promise.all([
    buildStockOutlook({ knex, now }), readUsedIds(knex),
    knex('products_catalog').where('active', true).select('id', 'inventory_unit', 'container_size', 'low_stock_threshold', 'no_restock'),
  ]);
  const rows = catalog.filter((row) => used.has(String(row.id)) || row.low_stock_threshold != null || outlook.get(String(row.id))?.need > 0);
  const ids = rows.map((row) => row.id);
  const [products, packSizes, requests] = await Promise.all([
    readPlanProducts({ knex, ids, now }), loadVerifiedPackSizes(knex, ids),
    exceptDrafts(knex('product_restock_requests').whereIn('product_id', ids).where('status', 'open')).select('product_id', 'source'),
  ]);
  const found = [];
  const missing = [];
  for (const row of rows) {
    const id = String(row.id);
    const product = products.get(id);
    const entry = outlook.get(id);
    if (!product || !entry) continue;
    const size = buildOrderSize(row, packSizes[row.id] || null);
    const lacks = missingDetails(product, size);
    if (lacks.length) missing.push({ name: product.name, lacks });
    const open = requests.filter((request) => String(request.product_id) === id);
    const reason = lowReason(entry, product.onHand, product.unit);
    if (!reason || listed.has(id) || open.some((request) => DISPATCHABLE_SOURCES.includes(request.source))) continue;
    if (row.no_restock && reason !== 'upcoming') continue;
    const line = lowLine({ product, entry, reason, size, asked: open.length > 0 });
    if (line) found.push({ item: line, reason, dailyUse: entry.dailyUse });
  }
  const items = found.map(({ item }) => item);
  const byName = (a, b) => a.name.localeCompare(b.name);
  items.sort(byName);
  return { lowStock: { items, ...totalsOf(items), notes: [], warnings: [] }, missing: missing.sort(byName), needs: new Map([...outlook].map(([id, entry]) => [id, entry.need])), candidates: found };
}

module.exports = { buildLowStock, lowLine, missingDetails };
