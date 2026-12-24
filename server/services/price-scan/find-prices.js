// "Find a better price" on the Price Match page (owner plan 2026-12-23): every price we hold for one product and its approved
// generics, side by side per ounce with delivery counted. Read-only, and it asks no store: what it shows is the approved price
// list, SiteOne's own price of today when it was read later (price-watch.js), the prices the weekly check kept (keep-prices.js)
// and what our SiteOne invoices say we pay.
//
// The best one is never a guess: not a price whose delivery cost is estimated, not one from another seller on a marketplace,
// and not a generic we may not buy yet (approved_product_generics.buy_ok).
const dbModule = require('../../models/db');
const { addETDays, etDateString } = require('../../utils/datetime-et');
const { loadMatchCatalog } = require('../purchase-receipts/product-matcher');
const {
  PRICE_MAX_AGE_DAYS, loadItems, loadPrices, loadGenerics, loadListingKeys, productOf, pricesOf, whatToDo, isGenericProduct, beforeTax, isOneContainer, ouncesIn, itemKey, listingKey,
} = require('./invoice-check');
const { quantityToOz } = require('./extract');
const { SOURCE } = require('./keep-prices');
const { newestByItem, READING_MAX_AGE_DAYS } = require('./price-watch');

const KEPT_MAX_AGE_DAYS = 45; // the check gets round to every product in about four weeks
const LISTED_FOR_DAYS = 730; // a price list row this old still names the listing a newer SiteOne reading is of
const MAX_MATCHES = 8;
const SAME_START = 12; // letters two names of one listing share
const plain = (value) => String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const etDay = (value) => (value instanceof Date ? value.toISOString() : String(value)).slice(0, 10); // a DATE column
const cents = (value) => Math.round(value * 100) / 100;

// The products a typed name, EPA number or SiteOne item number can mean, the closest name first.
async function matchProducts(conn, products, q) {
  const wanted = plain(q);
  const coded = new Set(await conn('vendor_pricing').join('vendors', 'vendors.id', 'vendor_pricing.vendor_id')
    .whereRaw("LOWER(vendors.name) = 'siteone'").where('vendor_pricing.is_active', true).where('vendor_pricing.vendor_sku', q).pluck('product_id'));
  const isCode = (product) => product.epa_reg_number === q || coded.has(product.id);
  const words = wanted.split(' ');
  const isNamed = (name) => words.every((word) => name.split(' ').some((part) => part.startsWith(word)));
  const closeness = (product) => {
    const name = plain(product.name);
    if (isCode(product) || name === wanted) return 0;
    return name.startsWith(wanted) ? 1 : 2;
  };
  return products.filter((product) => isCode(product) || (wanted && isNamed(plain(product.name))))
    .sort((a, b) => closeness(a) - closeness(b) || a.name.localeCompare(b.name))
    .map((product) => ({ product, exact: closeness(product) === 0 }));
}

// The prices the weekly check kept, in the shape of price list rows.
async function loadKept(conn, now) {
  const rows = await conn('price_snapshots').join('vendors', 'vendors.id', 'price_snapshots.vendor_id')
    .where('price_snapshots.source_type', SOURCE).where('price_snapshots.captured_at', '>=', addETDays(now, -KEPT_MAX_AGE_DAYS))
    .whereRaw('vendors.active IS NOT FALSE').select('price_snapshots.*', 'vendors.name as vendor_name');
  return rows.map(({ shipping_estimate: delivery, source_url: url, captured_at: readAt, ...row }) => ({
    ...row, vendor_product_url: url, price_read_at: readAt, kept: { ...row.metadata, delivery: delivery ?? row.metadata?.guess ?? null },
  }));
}

const isSameSize = (a, b) => a > 0 && b > 0 && Math.abs(a - b) <= b * 0.02;

// A saved number can be another item's, or cover two sizes: the listing we read must name the row's own product, begin like
// the row's own link, and be one container of its size.
function isSameItem(row, { title, uom }, lookup) {
  const [ounces, link] = [ouncesIn(title), listingKey(row.vendor_product_url)];
  return isSameSize(ounces, quantityToOz(row.quantity)) && isOneContainer({ title, uom, ounces })
    && productOf(title, lookup)?.id === row.product_id && (!link || link.slice(0, SAME_START) === itemKey(title).slice(0, SAME_START));
}

// SiteOne's price as we last read it signed in, when that is newer than the saved one. One it no longer sells to us is left out.
function withReading(row, reading, lookup) {
  if (!reading || reading.read_on <= etDateString(new Date(row.price_read_at))) return row;
  if (reading.status === 'not_sold') return null; // taken down: read without a name
  if (!isSameItem(row, reading, lookup)) return row;
  if (reading.status === 'by_request') return null;
  if (reading.status !== 'priced') return row;
  const sticker = { price: Number(reading.price), price_amount: Number(reading.price), price_read_at: new Date(`${reading.read_on}T17:00:00Z`) };
  return { ...row, ...sticker, normalized_unit_price: null, price_per_oz: null, landed_unit_price: null, landed_cost: null, tax_rate: null };
}

async function loadAllPrices(conn, now) {
  const [saved, kept, readings, catalog, listingKeys] = await Promise.all([
    loadPrices(conn, now, { maxAgeDays: LISTED_FOR_DAYS }), loadKept(conn, now), newestByItem(conn, 'account', etDateString(now)), loadMatchCatalog(conn), loadListingKeys(conn, now),
  ]);
  const lookup = { catalog, listingKeys, byId: new Map(catalog.products.map((product) => [product.id, product])) };
  const oldest = etDateString(addETDays(now, -READING_MAX_AGE_DAYS));
  const readingOf = (row) => {
    const reading = String(row.vendor_name).toLowerCase() === 'siteone' ? readings.get(String(row.vendor_sku || '').trim()) : null;
    return reading?.read_on >= oldest ? reading : null;
  };
  const isRecent = (row) => row && new Date(row.price_read_at) >= addETDays(now, -PRICE_MAX_AGE_DAYS);
  const prices = new Map([...saved].map(([id, rows]) => [id, rows.map((row) => withReading(row, readingOf(row), lookup)).filter(isRecent)]));
  for (const row of kept) prices.set(row.product_id, [...(prices.get(row.product_id) || []), row]);
  return prices;
}

// The brands a product is an approved generic of.
const brandsOf = (product, generics, byId) => generics
  .filter((g) => g.active && !g.former_name && g.product_id !== product.id && isGenericProduct(product, g))
  .map((g) => byId.get(g.product_id)).filter(Boolean);

// A kept price knows its delivery cost, or the check's guess; a saved one is worked out by the scorer.
function deliveryOf({ row, shipping, rank, perOz, perUnit, price }) {
  if (row.kept?.delivery == null) return { shipping, rate: rank ?? null };
  const [sticker, amount] = [perOz ?? perUnit, Number(row.kept.delivery)];
  return { shipping: { amount, basis: row.kept.shipping }, rate: sticker == null ? null : sticker * ((price + amount) / price) };
}

// "Walmart.com" at Walmart Business is the store itself.
function otherSeller({ kept, vendor_name: store }) {
  if (!kept?.seller) return null;
  return `${plain(store)} `.startsWith(`${plain(kept.seller).replace(/ com$/, '')} `) ? null : kept.seller;
}

// The delivered total the rate stands for, so the two always agree.
function deliveredTotal({ price, perOz, perUnit, statedPackTotal }, { shipping, rate }) {
  const sticker = perOz ?? perUnit;
  return cents(rate != null && sticker > 0 ? price * (rate / sticker) : statedPackTotal + (shipping?.amount || 0));
}
// Without a rate the scorer works out no delivery: then only a cost the row states itself is known.
const isDeliveryKnown = ({ row, price }, { shipping, rate }) => Boolean(shipping) || rate != null || row.shipping_cost != null || Number(row.landed_cost) > price;

function offerOf(scored, { mode, advice, byId }) {
  const { row, price } = scored;
  const { shipping, rate } = deliveryOf(scored);
  const { generic, approvedOn, action } = advice.get(row.id);
  return {
    id: row.id, name: generic || byId.get(row.product_id)?.name, generic: Boolean(generic), approvedOn: approvedOn ? etDay(approvedOn) : null, action, store: row.vendor_name,
    branch: row.branch_name || null, seller: otherSeller(row), price: cents(price), delivered: deliveredTotal(scored, { shipping, rate }), deliveryKnown: isDeliveryKnown(scored, { shipping, rate }), pack: row.quantity || null,
    shipping: shipping ? { amount: cents(shipping.amount), estimated: shipping.basis === 'estimated' } : null,
    rate, per: mode === 'oz' ? 'oz' : 'each', url: row.vendor_product_url || null, checkedOn: etDateString(new Date(row.price_read_at)), readAt: new Date(row.price_read_at).getTime(), found: Boolean(row.kept),
  };
}

// What one store asks for one size of one thing is the price read last: an older one is out of date, also when it was lower.
// The same listing can be saved under the brand and under its generic.
function newestOfEach(offers) {
  const seen = new Set();
  return [...offers].sort((a, b) => b.readAt - a.readAt).filter((offer) => {
    const key = [offer.name, offer.action, offer.store, offer.seller, quantityToOz(offer.pack) ?? offer.pack].join('|');
    return !seen.has(key) && seen.add(key);
  });
}

const canWin = (offer) => offer.rate != null && !offer.shipping?.estimated && !offer.seller && offer.action === 'buy';

// How much less than the last price we paid for one container of the same size; null when we never bought that size.
function lessThanPaid(offer, paid) {
  const ounces = quantityToOz(offer.pack);
  const [last] = paid.filter((line) => line.perOz && isSameSize(line.price / line.perOz, ounces)).sort((a, b) => b.on.localeCompare(a.on));
  return last ? cents(last.price - offer.delivered) : null;
}

// What we pay SiteOne now, with its price per ounce when the invoice line is one container of a size it states.
function paidFor({ name, title, uom, latest }) {
  const ounces = ouncesIn(title);
  return { name, title, ...latest, perOz: ounces > 0 && isOneContainer({ title, uom, ounces }) ? latest.price / ounces : null };
}

async function pricesFor(product, { conn, now, products, scoreVendorRows }) {
  const score = scoreVendorRows || require('../../routes/admin-inventory').scoreVendorRows;
  const [prices, generics, { items }] = await Promise.all([loadAllPrices(conn, now), loadGenerics(conn), loadItems({ conn, now, scoreVendorRows })]);
  const byId = new Map(products.map((p) => [p.id, p]));
  const roots = [product, ...brandsOf(product, generics, byId)];
  const advice = new Map();
  const rows = roots.flatMap((root) => pricesOf(root, prices, generics, { products }).filter((row) => {
    if (advice.has(row.id)) return false;
    advice.set(row.id, whatToDo(row, root, generics));
    return true;
  }));
  const { mode, ranked } = score(rows.map(beforeTax), product);
  const offers = newestOfEach(ranked.map((scored) => offerOf(scored, { mode, advice, byId })))
    .sort((a, b) => (a.rate ?? Infinity) - (b.rate ?? Infinity) || a.price - b.price);
  const related = generics.filter((g) => g.active && !g.former_name && roots.some((root) => root.id === g.product_id));
  const family = new Set([...roots, ...products.filter((p) => related.some((g) => isGenericProduct(p, g)))].map((p) => p.id));
  const paid = items.filter((item) => family.has(item.productId)).map(paidFor);
  return {
    product: { id: product.id, name: product.name, genericOf: roots.slice(1).map((root) => root.name) },
    offers: offers.map((offer) => ({ ...offer, lessThanPaid: lessThanPaid(offer, paid) })), best: offers.find(canWin)?.id || null, paid,
  };
}

/** One product's prices, or the products the words could mean when that is not one. `id` picks one of them. */
async function findPrices({ q = '', id = null }, { conn = dbModule, now = new Date(), scoreVendorRows } = {}) {
  const products = await conn('products_catalog').where({ active: true }).select('id', 'name', 'epa_reg_number', 'container_size', 'unit_size_oz');
  const hits = id ? [] : await matchProducts(conn, products, String(q).trim());
  const exact = hits.filter((hit) => hit.exact);
  const [only] = [exact, hits].filter((list) => list.length === 1).map((list) => list[0].product);
  const picked = id ? products.find((product) => product.id === id) : only;
  return {
    matches: hits.filter((hit) => hit.product !== picked).slice(0, MAX_MATCHES).map(({ product }) => ({ id: product.id, name: product.name })),
    result: picked ? await pricesFor(picked, { conn, now, products, scoreVendorRows }) : null,
  };
}

module.exports = { findPrices };
