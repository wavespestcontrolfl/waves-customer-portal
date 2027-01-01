// Solutions Pest & Lawn (solutionsstores.com) — Magento storefront. Catalog
// search returns product tiles linking to the detail page. Most products are
// CONFIGURABLE (one URL, many size variants): the page-level JSON-LD Offer/title
// carry no size, but Magento's jsonConfig lists each variant's size label + price —
// so magentoVariants:true lets the scanner size-match the right variant instead of
// abandoning the page. JSON-LD Offer + [data-price-amount] remain DOM fallbacks.
//
// Shipping (read and tried in its cart 2027-01-01, 13 sizes of 11 products): the store adds it to the item's price in the cart,
// where its own shipping line is then free. A size with freight "1" has it in the price shown; freight "0" (shown with a star,
// "Price does not include freight") does not. The page also states the lowest and highest price of its sizes with shipping in.
const { makeAdapter, searchQuery } = require('./base');

const RANGE_RE = /Min\s*:\s*([\d,]+(?:\.\d+)?)\s*-\s*Max\s*:\s*([\d,]+(?:\.\d+)?)/i;
const cents = (value) => Math.round(value * 100) / 100;

function rangeOf(text) {
  const found = RANGE_RE.exec(text || '');
  return found && { min: Number(found[1].replace(/,/g, '')), max: Number(found[2].replace(/,/g, '')) };
}

// The price with shipping of each size the page proves. The lowest one is a size's own only when every other size costs more
// than that before shipping. The highest is the last size's when all the others are known and lower.
function provenDelivered(variants, { min, max }) {
  const proven = new Map(variants.filter(({ freight }) => freight === '1').map((one) => [one, one.price]));
  const lowest = variants.find((one) => one.price <= min && variants.every((other) => other === one || other.price > min));
  if (lowest && !proven.has(lowest)) proven.set(lowest, min);
  const left = variants.filter((one) => !proven.has(one));
  if (left.length === 1 && left[0].price <= max && [...proven.values()].every((price) => price < max)) proven.set(left[0], max);
  return proven;
}

/** PURE: puts the shipping the page states on each size. One it does not prove gets the dearest size's, as an estimate. */
function withShipping(snapshot) {
  const { variants = [], deliveredText } = snapshot;
  const range = rangeOf(deliveredText);
  // Every size of the page (`of` is how many it has) must be read and in stock: one left out could be the lowest or the highest.
  const isWhole = range && variants.length > 0 && variants.every(({ freight, availabilityRaw, of }) => ['0', '1'].includes(freight) && availabilityRaw === 'InStock' && of === variants.length);
  const delivered = isWhole ? provenDelivered(variants, range) : new Map();
  const dearest = [...variants].sort((a, b) => b.price - a.price)[0];
  const guess = isWhole && dearest.freight === '0' && range.max >= dearest.price ? { amount: cents(range.max - dearest.price), basis: 'estimated', note: "the store's shipping for its dearest size" } : undefined;
  const shippingOf = (one) => {
    if (one.freight === '1') return { amount: 0, basis: 'free', note: 'shipping in the price' };
    return delivered.has(one) ? { amount: cents(delivered.get(one) - one.price), basis: 'flat', note: "the store's own shipping" } : guess;
  };
  return { ...snapshot, variants: variants.map((one) => ({ ...one, shipping: shippingOf(one) })) };
}

module.exports = makeAdapter({
  key: 'solutions',
  priceType: 'public',
  buildSearchUrl: (p) => {
    const q = searchQuery(p);
    return q ? `https://www.solutionsstores.com/catalogsearch/result/?q=${encodeURIComponent(q)}` : null;
  },
  productLinkSelectors: ['.product-item-link', '.product-item-info a.product', '.products a.product-item-link'],
  titleSelector: 'h1.page-title .base, h1.page-title, h1[itemprop="name"], h1',
  priceSelectors: ['[data-price-type="finalPrice"] .price', '[itemprop="price"]', '.price-wrapper .price', '.price'],
  availabilitySelector: '[itemprop="availability"], .stock.available, .stock.unavailable, .availability',
  magentoVariants: true, // size+price live in Magento jsonConfig, not JSON-LD/title
  deliveredSelectors: ['.product-info-price .price'],
  tidySnapshot: withShipping,
});
module.exports.withShipping = withShipping;
