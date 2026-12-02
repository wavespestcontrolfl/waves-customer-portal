'use strict';

const db = require('../models/db');
const { safeHttpsUrl } = require('./service-report/commercial-partner-mode');
const { dateOnlyStamp } = require('./service-report/time-format');

function formatEpaRegDisplay(rawEpa) {
  const epa = String(rawEpa || '').trim();
  return !epa || /^(n\/?a|none)$/i.test(epa) ? 'Not EPA-registered' : epa;
}

function firstNonEmpty(...values) {
  for (const val of values) {
    const text = String(val == null ? '' : val).trim();
    if (text) return text;
  }
  return null;
}

async function loadCatalogMaps(productRows, database) {
  const byId = new Map();
  const byName = new Map();
  const ids = [...new Set(productRows.map((r) => r.product_id).filter(Boolean).map(String))];
  const missingNames = [...new Set(
    productRows
      .filter((r) => !r.product_id && r.product_name)
      .map((r) => String(r.product_name).trim())
      .filter(Boolean),
  )];

  const catalogCols = ['id', 'name', 'active_ingredient', 'epa_reg_number', 'signal_word', 'label_url', 'sds_url'];
  if (ids.length) {
    const rows = await database('products_catalog').whereIn('id', ids).select(catalogCols);
    for (const row of rows) {
      if (row?.id) byId.set(String(row.id), row);
      if (row?.name) byName.set(String(row.name).trim().toLowerCase(), row);
    }
  }
  if (missingNames.length) {
    const lowerMissingNames = [...new Set(missingNames.map((n) => n.toLowerCase()))];
    const nameMatchQuery = database('products_catalog');
    const rows = typeof database.raw === 'function'
      ? await nameMatchQuery.whereIn(database.raw('LOWER(name)'), lowerMissingNames).select(catalogCols)
      : await nameMatchQuery.whereIn('name', missingNames).select(catalogCols);
    for (const row of rows) {
      if (row?.name) byName.set(String(row.name).trim().toLowerCase(), row);
    }
  }
  return { byId, byName };
}

function toAppliedProductRow(row, catalogMaps) {
  const catalog = (row.product_id && catalogMaps.byId.get(String(row.product_id)))
    || (row.product_name && catalogMaps.byName.get(String(row.product_name).trim().toLowerCase()))
    || {};
  const name = firstNonEmpty(catalog.name, row.product_name);
  if (!name) return null;

  const rawEpa = firstNonEmpty(row.epa_reg_number, catalog.epa_reg_number);
  const epaReg = formatEpaRegDisplay(rawEpa);
  const productId = firstNonEmpty(row.product_id, catalog.id);
  const key = productId
    ? `id:${productId}`
    : `name:${name.toLowerCase()}|${String(rawEpa || '').trim().toLowerCase()}`;
  const lastAppliedDate = dateOnlyStamp(row.service_date) || null;

  return {
    key,
    name,
    activeIngredient: firstNonEmpty(row.active_ingredient, catalog.active_ingredient),
    epaReg,
    signalWord: firstNonEmpty(catalog.signal_word),
    labelUrl: safeHttpsUrl(catalog.label_url),
    sdsUrl: safeHttpsUrl(catalog.sds_url),
    lastAppliedDate,
  };
}

/**
 * Aggregate unique customer-visible products applied across visible,
 * unsuppressed completed service records, enriched with official Label & SDS
 * links from `products_catalog`.
 */
async function listPortalAppliedProducts({ visibleRecordIds = [], database = db, limit = 40 } = {}) {
  const ids = [...new Set((Array.isArray(visibleRecordIds) ? visibleRecordIds : []).filter(Boolean))];
  if (!ids.length) return [];

  const rows = await database('service_products')
    .join('service_records', 'service_records.id', 'service_products.service_record_id')
    .whereIn('service_products.service_record_id', ids)
    .select(
      'service_products.product_id',
      'service_products.product_name',
      'service_products.active_ingredient',
      'service_products.epa_reg_number',
      'service_products.created_at',
      'service_records.service_date',
    )
    .orderBy('service_records.service_date', 'desc')
    .orderBy('service_products.created_at', 'desc');

  if (!rows.length) return [];
  const sortedRows = [...rows].sort((a, b) => {
    const dateDiff = (dateOnlyStamp(b.service_date) || '').localeCompare(dateOnlyStamp(a.service_date) || '');
    if (dateDiff !== 0) return dateDiff;
    return String(b.created_at || '').localeCompare(String(a.created_at || ''));
  });
  const catalogMaps = await loadCatalogMaps(sortedRows, database);
  const maxItems = Math.max(1, Number(limit) || 40);
  const items = [];
  const seen = new Set();

  for (const row of sortedRows) {
    const item = toAppliedProductRow(row, catalogMaps);
    if (!item || seen.has(item.key)) continue;
    seen.add(item.key);
    items.push(item);
    if (items.length >= maxItems) break;
  }

  return items;
}

module.exports = {
  listPortalAppliedProducts,
};
