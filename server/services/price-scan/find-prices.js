// "Find a better price" on the Price Match page (owner plan 2026-12-23): every price we hold for one product and its approved
// generics, side by side per ounce with delivery counted. Read-only, and it asks no store: what it shows is the approved price
// list, SiteOne's own price of today when it was read later (price-watch.js), the prices the daily check kept (keep-prices.js)
// and what our SiteOne invoices say we pay. Live deal emails are shown beside them and change no price.
//
// The best one is never a guess: not a price whose delivery cost is estimated, not one from another seller on a marketplace,
// and not a generic we may not buy yet (approved_product_generics.buy_ok).
const dbModule = require('../../models/db');
const { addETDays, etDateString } = require('../../utils/datetime-et');
const { loadMatchCatalog } = require('../purchase-receipts/product-matcher');
const {
  PRICE_MAX_AGE_DAYS, loadItems, loadPrices, loadGenerics, loadListingKeys, productOf, pricesOf, whatToDo, isGenericProduct, namesBrand, beforeTax, isOneContainer, ouncesIn, itemKey, listingKey,
} = require('./invoice-check');
const { extractCountToken, packAmount, quantityToOz } = require('./extract');
const { SOURCE } = require('./keep-prices');
const { newestByItem } = require('./price-watch');
const { GOOGLE, loadKnownSellers } = require('./google-sellers');
const { isUnavailable } = require('./compare');
const { listEntry } = require('./my-list');
const { packageMeasure } = require('../product-costing');
const { loadRebates, afterRebate } = require('./rebates');
const { dealsForProduct } = require('../procurement/siteone-deals-digest');

const LISTED_FOR_DAYS = 730; // a price list row this old still names the listing a newer SiteOne reading is of
const MAX_MATCHES = 8;
const MIN_LESS = 0.5; // dollars: pennies less is the same price
const SAME_START = 12; // letters two names of one listing share
const plain = (value) => String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const etDay = (value) => (value instanceof Date ? value.toISOString() : String(value)).slice(0, 10); // a DATE column
const cents = (value) => Math.round(value * 100) / 100;

// The products a typed name, EPA number or SiteOne item number can mean, the closest name first. A product also goes by its
// saved other names and by the name its approval as a generic has.
async function matchProducts({ products, aliasRows }, q, { conn }) {
  const wanted = plain(q);
  const [codes, generics] = await Promise.all([
    conn('vendor_pricing').join('vendors', 'vendors.id', 'vendor_pricing.vendor_id').whereRaw("LOWER(vendors.name) = 'siteone'")
      .where('vendor_pricing.is_active', true).where('vendor_pricing.vendor_sku', q).pluck('product_id'),
    loadGenerics(conn),
  ]);
  const coded = new Set(codes);
  const other = (product) => [...aliasRows.filter((row) => row.id === product.id).map((row) => row.alias_name),
    ...generics.filter((g) => g.active && g.generic_product_id === product.id).map((g) => g.generic_name)];
  const words = wanted.split(' ');
  const isNamed = (name) => words.every((word) => name.split(' ').some((part) => part.startsWith(word)));
  const closeness = (product) => {
    if (product.epa_reg_number === q || coded.has(product.id)) return 0;
    const [name, ...others] = [product.name, ...other(product)].map(plain);
    const fits = wanted ? [name, ...others].filter(isNamed) : [];
    if (fits.includes(wanted)) return 0;
    if (!fits.length) return null;
    return name.startsWith(wanted) ? 1 : 2;
  };
  return products.map((product) => ({ product, close: closeness(product) })).filter((hit) => hit.close != null)
    .sort((a, b) => a.close - b.close || a.product.name.localeCompare(b.product.name))
    .map(({ product, close }) => ({ product, exact: close === 0 }));
}

// The prices the daily check kept, in the shape of price list rows.
async function loadKept(conn, now) {
  const rows = await conn('price_snapshots').join('vendors', 'vendors.id', 'price_snapshots.vendor_id')
    .where('price_snapshots.source_type', SOURCE).where('price_snapshots.captured_at', '>=', addETDays(now, -PRICE_MAX_AGE_DAYS))
    .whereRaw('vendors.active IS NOT FALSE').select('price_snapshots.*', 'vendors.name as vendor_name');
  return rows.map(({ shipping_estimate: delivery, source_url: url, captured_at: readAt, ...row }) => ({
    ...row, vendor_product_url: url, price_read_at: readAt, kept: { ...row.metadata, delivery: delivery ?? row.metadata?.guess ?? null },
  }));
}

const isSameSize = (a, b) => a > 0 && b > 0 && Math.abs(a - b) <= b * 0.02;

// Sold by the piece, the listing must hold as many pieces as the row: a price for one trap is not the price of our box of 12.
// A row that states no count says nothing about it.
function isSameCount(quantity, title) {
  const saved = packAmount(quantity);
  return saved?.per !== 'each' || saved.amount === (packAmount(extractCountToken(title))?.amount ?? 1);
}

// Whether a listing is the row's product: it begins like the row's own link, or names the product when the row has no link.
function isSameListing(row, title, lookup) {
  const link = listingKey(row.vendor_product_url);
  return link ? link.slice(0, SAME_START) === itemKey(title).slice(0, SAME_START) : productOf(title, lookup)?.id === row.product_id;
}

// A saved number can be another item's, or cover two sizes: the listing we read must be one container of the row's size,
// and the row's product.
function isSameItem(row, { title, uom }, lookup) {
  const [ounces, link] = [ouncesIn(title), listingKey(row.vendor_product_url)];
  if (ounces == null) return Boolean(link) && link === itemKey(title) && (!uom || uom === 'EA') && isSameCount(row.quantity, title); // sold by the piece: only the very same listing
  return isSameSize(ounces, quantityToOz(row.quantity)) && isOneContainer({ title, uom, ounces }) && isSameListing(row, title, lookup);
}

// SiteOne's price as we last read it signed in, when that is newer than the saved one. One it no longer sells to us is sold out.
function withReading(row, reading, lookup) {
  if (!reading || reading.read_on <= etDateString(new Date(row.price_read_at))) return row;
  const readAt = new Date(`${reading.read_on}T17:00:00Z`);
  const soldOut = { ...row, availability_status: 'out_of_stock', price_read_at: readAt };
  if (reading.status === 'not_sold') return soldOut; // taken down: read without a name
  if (!isSameItem(row, reading, lookup)) return row;
  if (reading.status === 'by_request') return soldOut;
  if (isUnavailable(row)) return row; // a price says nothing of stock: sold out keeps its own day
  const sticker = { price: Number(reading.price), price_amount: Number(reading.price), price_read_at: readAt };
  return { ...row, ...sticker, normalized_unit_price: null, price_per_oz: null, landed_unit_price: null, landed_cost: null, tax_rate: null };
}

// The newest signed-in reading of a SiteOne row, and what isSameItem needs to know a listing by.
async function siteOneReadings(catalog, { conn, now }) {
  const [readings, listingKeys] = await Promise.all([newestByItem(conn, 'account', etDateString(now), { answered: true }), loadListingKeys(conn, now)]);
  return {
    lookup: { catalog, listingKeys, byId: new Map(catalog.products.map((product) => [product.id, product])) },
    readingOf: (row) => (String(row.vendor_name).toLowerCase() === 'siteone' ? readings.get(String(row.vendor_sku || '').trim()) : null),
  };
}

// Puts the newest signed-in reading on SiteOne's rows. Every other store's row stays as it is.
async function siteOneReader(catalog, options) {
  const { readingOf, lookup } = await siteOneReadings(catalog, options);
  return (row) => withReading(row, readingOf(row), lookup);
}

/** The approved price list by product, with SiteOne's price as we last read it, also where that is sold out. */
async function loadListedPrices(catalog, { conn, now }) {
  const [saved, read] = await Promise.all([loadPrices(conn, now, { maxAgeDays: LISTED_FOR_DAYS, withSoldOut: true }), siteOneReader(catalog, { conn, now })]);
  const isRecent = (row) => new Date(row.price_read_at) >= addETDays(now, -PRICE_MAX_AGE_DAYS);
  return new Map([...saved].map(([id, rows]) => [id, rows.map(read).filter(isRecent)]));
}

async function loadAllPrices(catalog, { conn, now }) {
  const [prices, kept] = await Promise.all([loadListedPrices(catalog, { conn, now }), loadKept(conn, now)]);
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

// Who sells it when that is not the store itself ("Walmart.com" at Walmart Business is). A marketplace price the check
// found with no seller named may be anybody's.
const MARKETPLACE_RE = /^(?:amazon|walmart)\b/i;
function otherSeller({ kept, vendor_name: store }) {
  if (!kept?.seller) return kept && MARKETPLACE_RE.test(store) ? 'a seller the page does not name' : null;
  return `${plain(store)} `.startsWith(`${plain(kept.seller).replace(/ com$/, '')} `) ? null : kept.seller;
}

// The delivered total the rate stands for, so the two always agree.
function deliveredTotal({ price, perOz, perUnit, statedPackTotal }, { shipping, rate }) {
  const sticker = perOz ?? perUnit;
  return cents(rate != null && sticker > 0 ? price * (rate / sticker) : statedPackTotal + (shipping?.amount || 0));
}
// Without a rate the scorer works out no delivery: then only a delivery cost the row states itself is known.
const isDeliveryKnown = ({ row }, { shipping, rate }) => Boolean(shipping) || rate != null || row.shipping_cost != null;

function offerOf(scored, { mode, advice, byId }) {
  const { row, price } = scored;
  const { shipping, rate } = deliveryOf(scored);
  const { generic, approvedOn, brand, action } = advice.get(row.id);
  return {
    id: row.id, name: generic || byId.get(row.product_id)?.name, generic: Boolean(generic), approvedOn: approvedOn ? etDay(approvedOn) : null, brand, action, store: row.vendor_name,
    branch: row.branch_name || null, seller: otherSeller(row), price: cents(price), delivered: deliveredTotal(scored, { shipping, rate }), deliveryKnown: isDeliveryKnown(scored, { shipping, rate }), pack: row.quantity || null,
    shipping: shipping ? { amount: cents(shipping.amount), estimated: shipping.basis === 'estimated' } : null,
    rate, per: mode === 'oz' ? 'oz' : 'each', measure: measureOf(row.quantity, byId.get(row.product_id)), title: row.kept?.name || null, url: row.vendor_product_url || null, checkedOn: etDateString(new Date(row.price_read_at)), readAt: new Date(row.price_read_at).getTime(), found: Boolean(row.kept),
    soldOut: isUnavailable(row),
  };
}

// What one store asks for one size of one thing is the price read last: an older one is out of date, also when it was lower or
// the store has sold out since. The same listing can be saved under the brand and under its generic.
function newestOfEach(offers) {
  const seen = new Set();
  return [...offers].sort((a, b) => b.readAt - a.readAt).filter((offer) => {
    const key = [offer.name, offer.action, offer.store, offer.seller, quantityToOz(offer.pack) ?? offer.pack].join('|');
    return !seen.has(key) && seen.add(key);
  }).filter((offer) => !offer.soldOut);
}

// A price we can compare: a rate, with a delivery cost that is known, from the store itself.
const isProven = (offer) => offer.rate != null && offer.deliveryKnown && !offer.shipping?.estimated && !offer.seller;
// The listing's own words: the name the daily check verified, and the page's address without the store's name.
const listingWords = ({ title, url }) => `${title || ''} ${String(url || '').replace(/^https?:\/\/[^/]+/i, '')}`;
const isBrandOffer = (offer, brand) => !offer.generic && offer.name === brand && namesBrand({ vendor_product_url: listingWords(offer) }, { name: brand });

// "1 lb" and "1 pt" are both 16 oz, but one is a weight. A size that does not say ("32 oz") goes by its product.
const measureOf = (size, product) => packageMeasure({ container_size: size }) || packageMeasure(product);
const isComparable = (one, other) => one.per === other.per && !(one.measure && other.measure && one.measure !== other.measure);
// Costs less per ounce (or piece), by more than half a percent: sizes are rounded to a hundredth of an ounce. Never when either side is unknown.
const isCheaper = (one, other) => Boolean(other) && isComparable(one, other) && one.rate < other.rate * 0.995;

// What we last paid SiteOne for the brand itself. An invoice is proof of a price too, when no store's own listing of it is on file.
function lastPaidForBrand(brand, items, now) {
  const [last] = items.filter((item) => item.productId === brand.id && item.lastOfBrand).map((item) => item.lastOfBrand)
    .filter((line) => namesBrand({ vendor_product_url: line.title }, brand) && line.ounces > 0 && isOneContainer(line) && line.on >= etDateString(addETDays(now, -PRICE_MAX_AGE_DAYS)))
    .sort((a, b) => b.on.localeCompare(a.on));
  return last && { delivered: last.price, pack: `${last.ounces} oz`, store: 'SiteOne', url: null, checkedOn: last.on, rate: last.price / last.ounces, per: 'oz', measure: packageMeasure(brand) };
}
const brandPriceOf = (brand, offers, { items, now }) => offers.find((offer) => isProven(offer) && isBrandOffer(offer, brand.name)) || lastPaidForBrand(brand, items, now);

// The one place that says a generic may be bought: at a proven price that is below a proven price of its brand (owner 2026-12-28).
function withGenericRule(offers, brands, bought) {
  const prices = new Map(brands.map((brand) => [brand.name, brandPriceOf(brand, offers, bought)]));
  const isAllowed = (offer) => !offer.generic || offer.action !== 'buy' || (isProven(offer) && isCheaper(offer, prices.get(offer.brand)));
  return offers.map((offer) => (isAllowed(offer) ? offer : { ...offer, action: 'not_cheaper' }));
}
// The cheapest one we can buy.
const bestOf = (offers) => offers.find((offer) => offer.rate != null && !offer.shipping?.estimated && !offer.seller && offer.action === 'buy');

// The last time we paid for one container of an offer's size, and how much less the offer is; null when we never bought that size.
function lastPaid(offer, paid) {
  const ounces = quantityToOz(offer.pack);
  return paid.filter((line) => line.perOz && isSameSize(line.price / line.perOz, ounces)).sort((a, b) => b.on.localeCompare(a.on))[0] || null;
}
function lessThanPaid(offer, paid) {
  const last = lastPaid(offer, paid);
  return last ? cents(last.price - offer.delivered) : null;
}

// A price Mark can be asked to match: the store's own, delivery known and not guessed, of the brand or a generic approved now,
// less than we last paid SiteOne, and not SiteOne's own new price for the very thing we bought.
function canAsk(offer, paid, namesOf) {
  const named = offer.generic ? Boolean(offer.approvedOn) : offer.action === 'buy';
  return isProven(offer) && named && offer.lessThanPaid >= MIN_LESS && !(offer.store.toLowerCase() === 'siteone' && namesOf(lastPaid(offer, paid).item).includes(offer.name));
}

// What the owner's list for Mark would say of this product, from the cheapest price Mark can be asked for.
async function askFor(offers, { paid, items, generics, byId, conn, now }) {
  // What a bought item goes by as an offer: its title or its product's name does not say that a brand's row was a generic.
  const namesOf = ({ generic, productId }) => (generic ? [generic]
    : [byId.get(productId).name, ...generics.filter((g) => g.active && isGenericProduct(byId.get(productId), g)).map((g) => g.generic_name)]);
  const offer = offers.find((one) => canAsk(one, paid, namesOf));
  if (!offer) return null;
  const { item, name, title } = lastPaid(offer, paid);
  const entry = await listEntry(item, items, { conn, now });
  return { ...entry, offerId: offer.id, name: name === title ? name : `${name}, ${offer.pack}`, wantedPrice: offer.delivered, wantedFrom: offer.store };
}

// What we pay SiteOne now, with its price per ounce when the invoice line is one container of a size it states.
// A generic bought under the brand's own product goes by its own name.
function paidFor(item) {
  const { name, title, uom, generic, latest } = item;
  const ounces = ouncesIn(title);
  return { item, name: name === title ? name : generic || name, title, ...latest, perOz: ounces > 0 && isOneContainer({ title, uom, ounces }) ? latest.price / ounces : null };
}

// What every store asks now for a product and its approved generics, cheapest per ounce first.
function rankOffers(product, { products, prices, generics, items, now, score = require('../../routes/admin-inventory').scoreVendorRows }) {
  const byId = new Map(products.map((p) => [p.id, p]));
  const brands = brandsOf(product, generics, byId);
  const roots = [...brands, product]; // a generic is judged as the generic of its brands, before as a product of its own
  const advice = new Map();
  const rows = roots.flatMap((root) => pricesOf(root, prices, generics, { products }).filter((row) => {
    const [told, says] = [advice.get(row.id), { ...whatToDo(row, root, generics), brand: root.name }];
    if (!told) advice.set(row.id, says);
    else if (root !== product && says.action !== 'buy') told.action = says.action; // all right for one brand only: ask first
    return !told;
  }));
  const offersOf = (list) => {
    const { mode, ranked } = score(list.map(beforeTax), product);
    return ranked.map((scored) => offerOf(scored, { mode, advice, byId }));
  };
  const current = new Set(newestOfEach(offersOf(rows)).map((offer) => offer.id));
  const offers = offersOf(rows.filter((row) => current.has(row.id))) // what is sold out has no say in how the rest is compared
    .sort((a, b) => (a.rate ?? Infinity) - (b.rate ?? Infinity) || a.price - b.price);
  return { offers: withGenericRule(offers, roots, { items, now }), byId, brands, roots };
}

async function pricesFor(product, catalog, { conn, now, scoreVendorRows }) {
  const { products } = catalog;
  const [isKnownSeller, prices, generics, { items }] = await Promise.all([loadKnownSellers(conn), loadAllPrices(catalog, { conn, now }), loadGenerics(conn), loadItems({ conn, now, scoreVendorRows, eachSize: true })]);
  const { offers: ranked, byId, brands, roots } = rankOffers(product, { products, prices, generics, items, now, score: scoreVendorRows });
  const related = generics.filter((g) => g.active && !g.former_name && roots.some((root) => root.id === g.product_id));
  const family = new Set([...roots, ...products.filter((p) => related.some((g) => isGenericProduct(p, g)))].map((p) => p.id));
  const paid = items.filter((item) => family.has(item.productId)).map(paidFor);
  const { programs } = await loadRebates({ conn, now });
  const offers = ranked.map((offer) => ({ ...offer, lessThanPaid: lessThanPaid(offer, paid), rebate: afterRebate(offer, programs), sellerKnown: offer.store === GOOGLE && isKnownSeller(offer.seller) }));
  const deals = await dealsForProduct({
    names: [...new Set([product.name, ...offers.map((offer) => offer.name)])].filter(Boolean), stores: [...new Set(offers.map((offer) => offer.store))],
  }, { conn, now });
  return {
    deals,
    product: { id: product.id, name: product.name, genericOf: brands.map((brand) => brand.name) },
    offers, best: bestOf(offers)?.id || null, paid: paid.map(({ item, ...line }) => line), ask: await askFor(offers, { paid, items, generics, byId, conn, now }),
  };
}

/** One product's prices, or the products the words could mean when that is not one. `id` picks one of them. */
async function findPrices({ q = '', id = null }, { conn = dbModule, now = new Date(), scoreVendorRows } = {}) {
  const catalog = await loadMatchCatalog(conn);
  const hits = id ? [] : await matchProducts(catalog, String(q).trim(), { conn });
  const exact = hits.filter((hit) => hit.exact);
  const [only] = [exact, hits].filter((list) => list.length === 1).map((list) => list[0].product);
  const picked = id ? catalog.products.find((product) => product.id === id) : only;
  return {
    matches: hits.filter((hit) => hit.product !== picked).slice(0, MAX_MATCHES).map(({ product }) => ({ id: product.id, name: product.name })),
    result: picked ? await pricesFor(picked, catalog, { conn, now, scoreVendorRows }) : null,
  };
}

module.exports = { findPrices, loadAllPrices, loadListedPrices, siteOneReader, siteOneReadings, isSameItem, isSameListing, isSameSize, otherSeller, rankOffers, brandPriceOf, isProven, isComparable, isCheaper }; // generic-check.js asks the same of every pair
