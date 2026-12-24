// "Find a better price" on the Price Match page (owner plan 2026-12-23): every price we hold for one product and its approved
// generics, side by side per ounce with delivery counted. Read-only, and it asks no store: what it shows is the approved price
// list, SiteOne's own price of today when it was read later (price-watch.js), the prices the weekly check kept (keep-prices.js)
// and what our SiteOne invoices say we pay.
//
// The best one is never a guess: not a price whose delivery cost is estimated, not one from another seller on a marketplace,
// and not a generic we may not buy yet (approved_product_generics.buy_ok).
const dbModule = require('../../models/db');
const { addETDays, etDateString } = require('../../utils/datetime-et');
const { loadItems, loadPrices, loadGenerics, pricesOf, whatToDo, isGenericProduct, beforeTax, isOneContainer, ouncesIn } = require('./invoice-check');
const { quantityToOz } = require('./extract');
const { SOURCE } = require('./keep-prices');
const { newestByItem, READING_MAX_AGE_DAYS } = require('./price-watch');

const KEPT_MAX_AGE_DAYS = 45; // the check gets round to every product in about four weeks
const MAX_MATCHES = 8;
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

// The newest price the weekly check kept for each product, store and size, in the shape of a price list row.
async function loadKept(conn, now) {
  const rows = await conn('price_snapshots').join('vendors', 'vendors.id', 'price_snapshots.vendor_id')
    .where('price_snapshots.source_type', SOURCE).where('price_snapshots.captured_at', '>=', addETDays(now, -KEPT_MAX_AGE_DAYS))
    .whereRaw('vendors.active IS NOT FALSE').orderBy('price_snapshots.captured_at', 'desc')
    .select('price_snapshots.*', 'vendors.name as vendor_name');
  const newest = new Map();
  for (const row of rows) {
    const key = [row.product_id, row.vendor_id, row.quantity].join('|');
    if (!newest.has(key)) newest.set(key, row);
  }
  return [...newest.values()].map(({ shipping_estimate: delivery, source_url: url, captured_at: readAt, ...row }) => ({
    ...row, vendor_product_url: url, price_read_at: readAt, kept: { delivery: delivery == null ? null : Number(delivery), ...row.metadata },
  }));
}

const isSaved = (kept, saved) => saved.some((row) => row.vendor_id === kept.vendor_id && Number(row.price_amount ?? row.price) === Number(kept.price));

// A saved number can be another item's, or cover two sizes: the listing we read must be one container of the row's own size.
function isSameItem(row, { title, uom }) {
  const [ounces, size] = [ouncesIn(title), quantityToOz(row.quantity)];
  return isSameSize(ounces, size) && isOneContainer({ title, uom, ounces });
}

// SiteOne's price as we last read it signed in, when that is newer than the saved one. One it no longer sells to us is left out.
function withReading(row, readings, oldest) {
  const reading = String(row.vendor_name).toLowerCase() === 'siteone' ? readings.get(String(row.vendor_sku || '').trim()) : null;
  if (!reading || reading.read_on < oldest || reading.read_on <= etDateString(new Date(row.price_read_at)) || !isSameItem(row, reading)) return row;
  if (['by_request', 'not_sold'].includes(reading.status)) return null;
  if (reading.status !== 'priced') return row;
  const sticker = { price: Number(reading.price), price_amount: Number(reading.price), price_read_at: new Date(`${reading.read_on}T17:00:00Z`) };
  return { ...row, ...sticker, normalized_unit_price: null, price_per_oz: null, landed_unit_price: null, landed_cost: null, tax_rate: null };
}

async function loadAllPrices(conn, now) {
  const [saved, kept, readings] = await Promise.all([loadPrices(conn, now), loadKept(conn, now), newestByItem(conn, 'account', etDateString(now))]);
  const oldest = etDateString(addETDays(now, -READING_MAX_AGE_DAYS));
  const prices = new Map([...saved].map(([id, rows]) => [id, rows.map((row) => withReading(row, readings, oldest)).filter(Boolean)]));
  for (const row of kept) {
    const listed = prices.get(row.product_id) || [];
    if (!isSaved(row, listed)) prices.set(row.product_id, [...listed, row]);
  }
  return prices;
}

// The brands a product is an approved generic of.
const brandsOf = (product, generics, byId) => generics
  .filter((g) => g.active && !g.former_name && g.product_id !== product.id && isGenericProduct(product, g))
  .map((g) => byId.get(g.product_id)).filter(Boolean);

// A kept price knows its delivery cost, or that it is a guess; a saved one is worked out by the scorer.
function deliveryOf({ row, shipping, rank, perOz, perUnit, price }) {
  if (row.kept?.delivery == null) return { shipping, rate: rank ?? null };
  const sticker = perOz ?? perUnit;
  return { shipping: { amount: row.kept.delivery, basis: row.kept.shipping }, rate: sticker == null ? null : sticker * ((price + row.kept.delivery) / price) };
}

const otherSeller = ({ kept, vendor_name: store }) => (kept?.seller && !plain(kept.seller).startsWith(plain(store)) ? kept.seller : null);

const approvedOn = (name, generics) => {
  const approval = generics.find((g) => g.active && g.generic_name === name);
  return approval ? etDay(approval.approved_on) : null;
};

// The delivered total the rate stands for, so the two always agree.
function deliveredTotal({ price, perOz, perUnit }, { shipping, rate }) {
  const sticker = perOz ?? perUnit;
  return cents(rate != null && sticker > 0 ? price * (rate / sticker) : price + (shipping?.amount || 0));
}

function offerOf(scored, { mode, advice, byId, generics }) {
  const { row, price } = scored;
  const { shipping, rate } = deliveryOf(scored);
  const { generic, action } = advice.get(row.id);
  return {
    id: row.id, name: generic || byId.get(row.product_id)?.name, generic: Boolean(generic), approvedOn: generic ? approvedOn(generic, generics) : null, action, store: row.vendor_name,
    branch: row.branch_name || null, seller: otherSeller(row), price: cents(price), delivered: deliveredTotal(scored, { shipping, rate }), pack: row.quantity || null,
    shipping: shipping ? { amount: cents(shipping.amount), estimated: shipping.basis === 'estimated' } : null,
    rate, per: mode === 'oz' ? 'oz' : 'each', url: row.vendor_product_url || null, checkedOn: etDateString(new Date(row.price_read_at)), found: Boolean(row.kept),
  };
}

// One price can be saved under the brand and under its generic. The one read last is shown.
function eachOnce(offers) {
  const newestFirst = [...offers].sort((a, b) => b.checkedOn.localeCompare(a.checkedOn));
  const seen = new Set();
  return newestFirst.filter((offer) => {
    const key = [offer.name, offer.store, offer.seller, offer.price, quantityToOz(offer.pack) ?? offer.pack].join('|');
    return !seen.has(key) && seen.add(key);
  });
}

const canWin = (offer) => offer.rate != null && !offer.shipping?.estimated && !offer.seller && offer.action === 'buy';

const isSameSize = (a, b) => a > 0 && b > 0 && Math.abs(a - b) <= b * 0.02;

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
  const offers = eachOnce(ranked.map((scored) => offerOf(scored, { mode, advice, byId, generics })))
    .sort((a, b) => (a.rate ?? Infinity) - (b.rate ?? Infinity) || a.price - b.price);
  const family = new Set([...roots.map((root) => root.id), ...rows.map((row) => row.product_id)]);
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
