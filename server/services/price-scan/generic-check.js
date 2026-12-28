// Is an approved generic cheaper than its brand? Owner 2026-12-28: "genrics should only be used or inventoried if they are
// cheaper than its counterpart" and "the price match agent should also be checking for generics".
//
// The prices, the per-ounce ranking and what counts as the brand's own listing are find-prices.js's: this file only asks them
// about every pair. Without a proven price on both sides the answer is `no_price`, which is not a yes.
// It writes nothing. Approving a generic, buying it and switching a pair off or on are the owner's.
const dbModule = require('../../models/db');
const { loadMatchCatalog } = require('../purchase-receipts/product-matcher');
const { isGenericProduct } = require('./invoice-check');
const { loadAllPrices, rankOffers, brandPriceOf, isProven, isCheaper } = require('./find-prices');

const SAME_STRENGTH = 0.02; // 40.7% and 40.8% are one strength

// The pairs a price can decide: approved now, or switched off for its price alone. One switched off for its label is not asked about.
async function loadPairs(conn) {
  const rows = await conn('approved_product_generics').select('*').orderBy('product_name').orderBy('generic_name');
  return rows.map((row) => ({ ...row, isOn: row.active, active: Boolean(row.active || row.off_for_price) }));
}

// Every active product, and each one switched off that a pair names: by its link, or alone by its name.
async function loadProducts(conn, pairs) {
  const { products } = await loadMatchCatalog(conn);
  const off = await conn('products_catalog').whereRaw('active IS NOT TRUE').select('*');
  const named = pairs.flatMap((pair) => {
    if (pair.generic_product_id || products.some((product) => isGenericProduct(product, pair))) return [pair.product_id, pair.generic_product_id];
    const hits = off.filter((product) => isGenericProduct(product, pair));
    return [pair.product_id, hits.length === 1 ? hits[0].id : null];
  });
  return [...products, ...off.filter((product) => named.includes(product.id))];
}

const shown = (offer) => offer && {
  delivered: offer.delivered, pack: offer.pack, store: offer.store, url: offer.url, checkedOn: offer.checkedOn, rate: offer.rate, per: offer.per,
};

function verdictOf(brand, generic) {
  if (!brand || !generic || brand.per !== generic.per) return 'no_price';
  return isCheaper(generic, brand) ? 'cheaper' : 'not_cheaper';
}

// One pair's answer. `offers` are the brand's and all its generics', cheapest per ounce first.
function checkPair(pair, product, context) {
  const { offers } = rankOffers(product, context);
  const brand = brandPriceOf(product, offers, context);
  const generics = offers.filter((offer) => isProven(offer) && offer.generic && offer.name === pair.generic_name);
  const [generic] = generics;
  const verdict = verdictOf(brand, generic);
  return {
    brandId: product.id, brand: product.name, generic: pair.generic_name, on: pair.isOn, verdict,
    brandPrice: shown(brand) || null, genericPrice: shown(generic) || null, cheaperOffers: generics.filter((offer) => isCheaper(offer, brand)).map(shown),
    lessPct: verdict === 'no_price' ? null : 1 - generic.rate / brand.rate,
  };
}

// "Azoxystrobin 5.73% + Propiconazole 9.54%" -> its actives with their strengths, or null when one states none.
function strengthsOf(ingredient) {
  const parts = String(ingredient || '').split(/\s*[+;,&]\s*|\s+and\s+/i).filter(Boolean).map((part) => ({
    name: part.replace(/\(.*?\)|[\d.]+\s*%/g, '').toLowerCase().replace(/[^a-z]+/g, ''), pct: Number(/([\d.]+)\s*%/.exec(part)?.[1]),
  }));
  return parts.length && parts.every(({ name, pct }) => name && pct > 0) ? parts.sort((a, b) => a.name.localeCompare(b.name)) : null;
}
const sameStrengths = (a, b) => a.length === b.length && a.every(({ name, pct }, i) => name === b[i].name && Math.abs(pct - b[i].pct) <= pct * SAME_STRENGTH);

function ownBest(product, context) {
  const offer = rankOffers(product, context).offers.find((one) => isProven(one) && one.name === product.name);
  return offer && { ...offer, measure: measureOf(offer.pack, product.container_size) };
}

// "1 lb" and "1 pt" are both 16 oz, but one is a weight. Null when neither the pack nor the product's own size says which.
const VOLUME_RE = /\b(?:fl|gal(?:lons?)?|quarts?|qt|pints?|pt|lit(?:er|re)s?|l|ml)\b/i;
const WEIGHT_RE = /\b(?:lbs?|pounds?|kg|g|grams?)\b/i;
const measureOf = (...sizes) => sizes.map((size) => String(size || '').replace(/(\d)([a-z])/gi, '$1 $2'))
  .map((size) => (VOLUME_RE.test(size) && 'volume') || (WEIGHT_RE.test(size) && 'weight')).find(Boolean) || null;
const isSameMeasure = (a, b) => a.per !== 'oz' || (a.measure !== null && a.measure === b.measure);

// For what we bought and has no generic: products already on our list with the same actives at the same strength that cost less.
// Only names for the owner to say yes to, after its label is read.
function possibleGenerics(spend, pairs, context) {
  const { products } = context;
  const isPaired = (product) => pairs.some((pair) => pair.product_id === product.id || isGenericProduct(product, pair));
  const known = products.filter((product) => product.active).map((product) => ({ product, strengths: strengthsOf(product.active_ingredient) })).filter(({ strengths }) => strengths);
  return known.filter(({ product }) => spend.get(product.id) > 0 && !isPaired(product)).flatMap(({ product, strengths }) => {
    const best = ownBest(product, context);
    if (!best) return [];
    return known.filter((other) => other.product.id !== product.id && sameStrengths(strengths, other.strengths))
      .map((other) => ({ other: other.product.name, offer: ownBest(other.product, context) }))
      .filter(({ offer }) => offer && isSameMeasure(offer, best) && isCheaper(offer, best))
      .map(({ other, offer }) => ({ product: product.name, possible: other, price: shown(best), possiblePrice: shown(offer), lessPct: 1 - offer.rate / best.rate }));
  });
}

/** Every approved pair, and the possible new ones. `items`: what we bought in the last year (invoice-check.js). */
async function checkGenerics({ conn = dbModule, now = new Date(), items = [], scoreVendorRows } = {}) {
  const spend = new Map();
  for (const { productId, yearlySpend } of items) spend.set(productId, (spend.get(productId) || 0) + yearlySpend);
  const pairs = await loadPairs(conn);
  const products = await loadProducts(conn, pairs);
  const { aliasRows } = await loadMatchCatalog(conn);
  const context = { products, generics: pairs, prices: await loadAllPrices({ products, aliasRows }, { conn, now }), items, now, score: scoreVendorRows };
  const byId = new Map(products.map((product) => [product.id, product]));
  const spentOn = (product, pair) => products.filter((p) => p.id === product.id || isGenericProduct(p, pair)).reduce((sum, p) => sum + (spend.get(p.id) || 0), 0);
  const checked = pairs.filter((pair) => pair.active && !pair.former_name && byId.has(pair.product_id)).map((pair) => {
    const product = byId.get(pair.product_id);
    return { genericId: products.find((p) => p.id !== product.id && isGenericProduct(p, pair))?.id ?? null, ...checkPair(pair, product, context), bought: spentOn(product, pair) > 0 };
  });
  return { pairs: checked, possible: possibleGenerics(spend, pairs, context) };
}

/** The generics' own products to look up at the stores this week: those of the brands we bought, the most bought first. */
async function genericsToScan(conn, spend, { limit }) {
  const pairs = (await loadPairs(conn)).filter((pair) => pair.active && !pair.former_name && spend.get(pair.product_id) > 0)
    .sort((a, b) => spend.get(b.product_id) - spend.get(a.product_id));
  const products = await loadProducts(conn, pairs);
  const wanted = pairs.map((pair) => products.find((product) => product.id !== pair.product_id && isGenericProduct(product, pair))).filter(Boolean);
  return [...new Set(wanted)].slice(0, limit);
}

module.exports = { checkGenerics, genericsToScan, strengthsOf };
