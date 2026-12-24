'use strict';

// A product's label or safety sheet, read from its maker and shown inside the portal. The bytes stay in memory for a few
// hours, so a crew opening the same label all morning asks the maker once. Nothing is stored.
const db = require('../models/db');
const { readProductDocument } = require('./estimate-product-docs');

const COLUMNS = { label: 'label_url', sds: 'sds_url' };
// SiteOne refuses a server's download, so the portal carries its own copy of this exact label (read 2026-12-23).
const COPIES = {
  'https://www.siteone.com/medias/sys_master/PimProductImages/assets/ProductAssets/US/LESCO/labelAsset/d00001542-label/d00001542-label.pdf':
    '/labels/lesco-crosscheck-plus-D00001542-label.pdf',
};
const KEEP_MS = 6 * 60 * 60 * 1000;
const KEEP_BYTES = 40 * 1024 * 1024;
const kept = new Map(); // address -> { bytes: Promise<Buffer>, size, until }, oldest first

function trim() {
  let total = 0;
  for (const [url, entry] of [...kept].reverse()) {
    total += entry.size;
    if (total > KEEP_BYTES) kept.delete(url);
  }
}

/** The PDF's bytes. Throws when its maker does not hand it over. */
function readDocument(url, options) {
  const found = kept.get(url);
  if (found && found.until > Date.now()) return found.bytes;
  const entry = { bytes: readProductDocument(COPIES[url] || url, options), size: 0, until: Date.now() + KEEP_MS };
  kept.delete(url);
  kept.set(url, entry);
  // A failed read is not kept: the next tap asks again.
  entry.bytes.then((bytes) => { entry.size = bytes.length; trim(); }, () => { if (kept.get(url) === entry) kept.delete(url); });
  return entry.bytes;
}

/** The catalog's address for a product's label or safety sheet, or null. */
async function productDocumentUrl(productId, type) {
  const column = Object.hasOwn(COLUMNS, type) ? COLUMNS[type] : null;
  const product = column && await db('products_catalog').where({ id: productId }).first(column);
  return product?.[column] || null;
}

module.exports = { productDocumentUrl, readDocument };
