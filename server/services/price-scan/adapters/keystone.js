// Keystone Pest Solutions (keystonepestsolutions.com): Zen Cart, server-rendered (checked 2026-12-30; it was BigCommerce
// before). Every page is /index.php, told apart by main_page. A search matches titles only, needs every word, and goes
// straight to the product page when one product matches. One size per page, stated in the title. No JSON-LD.
// The "Model" is a registration number, often one the maker has since replaced (Celsius 432-1507), so it is not used.
const { makeAdapter, searchQuery } = require('./base');

// A title also names the brands the product stands in for ("Empero Herbicide - 1.33 ounces (Compare to Sedgehammer)",
// "Taurus SC ... Replaces Termidor"). Those words must not make it one of those brands.
const OTHER_BRANDS = /\s*\((?:[^()]*\b)?(?:compare to|replaces|same (?:ai )?as|generic)\b[^()]*\)|\s*\b(?:compare to|replaces|same (?:ai )?as)\b.*$/gi;

module.exports = makeAdapter({
  key: 'keystone',
  priceType: 'public',
  buildSearchUrl: (p) => {
    const q = searchQuery(p);
    return q ? `https://www.keystonepestsolutions.com/index.php?main_page=advanced_search_result&search_in_description=0&keyword=${encodeURIComponent(q)}` : null;
  },
  searchMayLandOnProduct: true,
  isProductUrl: (url) => /[?&]main_page=product_info\b/.test(url),
  shortQueryFallback: true,
  productLinkSelectors: ['#indexProductList .itemTitle a'],
  titleSelector: '#productName',
  priceSelectors: ['#productPrices .productSpecialPrice', '#productPrices .productBasePrice'],
  availabilitySelector: '#cartAdd img, #cartAdd input[type="image"]', // the button is a picture: "Add to Cart" or "Sold Out"
  tidySnapshot: (snapshot) => ({
    ...snapshot,
    title: String(snapshot.title || '').replace(OTHER_BRANDS, '').replace(/(\d\.\d+)([A-Z]{1,2})\b/g, '$1 $2').trim(), // "6.2G" is our "6.2 G"
    availabilityText: String(snapshot.availabilityText || '').replace(/add to cart/i, 'In stock'),
  }),
});
