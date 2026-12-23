/**
 * Where the office goes to order a line on the restock list: the saved price row of the vendor SHOWN on the line,
 * read at list time so it follows later price edits. With no saved page, a search (or the front page) on that vendor's
 * own site, always in its own field: a search page is never handed out as the product's page.
 */
const db = require('../models/db');

const vendorKey = (name) => String(name || '').trim().toLowerCase();
const ASIN_RE = /^B0[A-Z0-9]{8}$/i;
const enc = encodeURIComponent;

// Each address was opened in a real browser with a product of ours on 2026-12-22.
const SEARCH_PAGES = {
  siteone: ({ sku, name }) => `https://www.siteone.com/en/search?text=${enc(sku || name)}`,
  // An Amazon item number is the address of its page.
  amazon: ({ sku, name }) => (ASIN_RE.test(sku || '') ? `https://www.amazon.com/dp/${enc(sku)}` : `https://www.amazon.com/s?k=${enc(name)}`),
  domyown: ({ name }) => `https://www.domyown.com/search?w=${enc(name)}`,
  'solutions pest & lawn': ({ name }) => `https://www.solutionsstores.com/catalogsearch/result/?q=${enc(name)}`,
  veseris: ({ name }) => `https://veseris.com/default/catalogsearch/result/?q=${enc(name)}`,
  'home depot': ({ name }) => `https://www.homedepot.com/s/${enc(name)}`,
  walmart: ({ name }) => `https://www.walmart.com/search?q=${enc(name)}`,
};

function vendorSearchUrl({ vendor, website, sku, name }) {
  const page = SEARCH_PAGES[vendorKey(vendor)];
  return page && (sku || name) ? page({ sku, name }) : website || null;
}

/** For lines of { productId, vendor }: a lookup giving that vendor's active price row and website. */
async function loadVendorListings(lines) {
  const names = [...new Set(lines.map((line) => vendorKey(line.vendor)).filter(Boolean))];
  if (!names.length) return () => ({});
  const vendors = await db('vendors').whereIn(db.raw('lower(trim(name))'), names).select('id', 'name', 'website');
  const prices = vendors.length ? await db('vendor_pricing')
    .whereIn('vendor_id', vendors.map((vendor) => vendor.id))
    .whereIn('product_id', [...new Set(lines.map((line) => line.productId).filter(Boolean))])
    .where('is_active', true)
    .select('product_id', 'vendor_id', 'vendor_sku', 'vendor_product_url') : [];
  return ({ productId, vendor }) => {
    const shown = vendors.find((row) => vendorKey(row.name) === vendorKey(vendor));
    const price = shown && prices.find((row) => row.vendor_id === shown.id && row.product_id === productId);
    return { sku: price?.vendor_sku || null, url: price?.vendor_product_url || null, website: shown?.website || null };
  };
}

/** The three order fields of one line. `saved` is what automatic ordering stored on the request; it wins whole. */
function orderLinkFields({ vendor, name, saved, listing }) {
  const own = saved.vendorSku || saved.vendorProductUrl ? { sku: saved.vendorSku || null, url: saved.vendorProductUrl || null } : listing;
  const url = own.url || null;
  return {
    vendorSku: own.sku || null,
    vendorProductUrl: url,
    vendorSearchUrl: url || !vendor ? null : vendorSearchUrl({ vendor, website: listing.website, sku: own.sku, name }),
  };
}

module.exports = { loadVendorListings, orderLinkFields };
