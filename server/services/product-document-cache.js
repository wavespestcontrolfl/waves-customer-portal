'use strict';

// A product's label or safety sheet, read from its maker and shown inside the portal. The bytes stay in memory for a few
// hours, so a crew opening the same label all morning asks the maker once.
const crypto = require('crypto');
const db = require('../models/db');
const PhotoService = require('./photos');
const { heldDocuments, heldColumns, documentLink } = require('./protocol-product-documents');
const { readProductDocument } = require('./estimate-product-docs');

const TYPES = ['label', 'sds'];
const REFERENCE_ID = /^document-/;
// SiteOne refuses a server's download, so the portal carries its own copy of this exact label (read 2026-12-23).
const COPIES = {
  'https://www.siteone.com/medias/sys_master/PimProductImages/assets/ProductAssets/US/LESCO/labelAsset/d00001542-label/d00001542-label.pdf':
    '/labels/lesco-crosscheck-plus-D00001542-label.pdf',
};
// Our own copies of files a server cannot read: SiteOne refuses it, and some EPA scans are too large or slow. Saved by
// ~/ops-oneshots/product-label-check on the Mac, which reads each one in a browser. The catalog keeps the maker's address.
const COPY_MAX_BYTES = 40 * 1024 * 1024;
const COPY_WAIT_MS = 10 * 1000;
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

const copyKey = (url) => `product-documents/${crypto.createHash('sha256').update(url).digest('hex')}.pdf`;

// Null when there is no copy, storage is down or slow, or the file is not a PDF: the maker is asked, as before.
async function storedCopy(url) {
  let timer;
  const stop = new AbortController();
  const late = new Promise((resolve) => { timer = setTimeout(() => { stop.abort(); resolve(null); }, COPY_WAIT_MS); });
  const read = PhotoService.getPhotoBuffer(copyKey(url), { maxBytes: COPY_MAX_BYTES, signal: stop.signal })
    .then(({ buffer }) => (buffer.subarray(0, 5).toString('latin1') === '%PDF-' ? buffer : null), () => null);
  return Promise.race([read, late]).finally(() => clearTimeout(timer));
}

async function readBytes(url, options) {
  if (COPIES[url]) return readProductDocument(COPIES[url], options);
  return await storedCopy(url) || readProductDocument(url, options);
}

/** The PDF's bytes. Throws when its maker does not hand it over. */
function readDocument(url, options) {
  const found = kept.get(url);
  if (found && found.until > Date.now()) return found.bytes;
  const entry = { bytes: readBytes(url, options), size: 0, until: Date.now() + KEEP_MS };
  kept.delete(url);
  kept.set(url, entry);
  // A failed read is not kept: the next tap asks again.
  entry.bytes.then((bytes) => { entry.size = bytes.length; trim(); }, () => { if (kept.get(url) === entry) kept.delete(url); });
  return entry.bytes;
}

// A link can end in the page it opens at (#page=5): the file is the same.
const fileOf = (url) => String(url).split('#')[0];

/** The address the portal holds for a product's label or safety sheet, or null. `named` is the one the screen shows: when the portal no
 *  longer holds it, the answer is null, never another edition. */
async function productDocumentUrl(productId, type, named) {
  if (!TYPES.includes(type)) return null;
  const row = REFERENCE_ID.test(productId) ? null : await db('products_catalog').where({ id: productId }).first(heldColumns);
  const held = heldDocuments(productId, type, row);
  return (named ? held.find((url) => [url, documentLink(url)].map(fileOf).includes(fileOf(named))) : held[0]) || null;
}

module.exports = { copyKey, productDocumentUrl, readDocument };
