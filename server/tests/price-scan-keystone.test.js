const { JSDOM } = require('jsdom');
const keystone = require('../services/price-scan/adapters/keystone');
const { scanProduct } = require('../services/price-scan/scanner');
const { shippingFor } = require('../services/price-scan/shipping-rules');

const SITE = 'https://www.keystonepestsolutions.com/index.php?main_page=';
const productUrl = (id) => `${SITE}product_info&cPath=33_35&products_id=${id}`;
const vendor = { vendor_id: 'k', name: 'Keystone Pest Solutions' };
const CART = '<input type="hidden" name="products_id" value="1"><input type="image" src="addtocart.png" alt="Add to Cart">';
const SOLD_OUT = '<img src="button_sold_out.gif" title="Sold Out" alt="(image for) Sold Out">';

// The parts of the live pages the reader uses, as they were on 2026-12-30.
const productPage = ({ title, price, model, cart = CART }) => `<h1 id="productName">${title}</h1>
  <h2 id="productPrices">Price: ${price}</h2><span>Model: <br><span class="smallText">[${model}]</span></span>
  <div id="cartAdd">${cart}</div>`;
const base = (usd) => `<span class="productBasePrice">$${usd}</span>`;
const listPage = (ids) => `<div id="indexProductList">${ids.map((id) => `<h3 class="itemTitle"><a href="${productUrl(id)}">x</a></h3>`).join('')}</div>
  <ul><li><a href="${productUrl(959)}">a best seller from the menu</a></li></ul>`;

// A browser page over saved HTML: `pages` by address, `lands` for a search that goes straight to a product.
function fakePage({ pages, lands = {} }) {
  const opened = [];
  let dom = new JSDOM('');
  let at = 'about:blank';
  return {
    opened,
    goto: async (url) => {
      at = lands[url] || url;
      opened.push(at);
      dom = new JSDOM(pages[at] || '<p>There is no product that matches the search criteria.</p>', { url: at });
      Object.defineProperty(dom.window.HTMLElement.prototype, 'innerText', { get() { return this.textContent; } });
    },
    url: () => at,
    context: () => null,
    waitForSelector: async () => null,
    evaluate: async (fn, arg) => {
      const before = global.document;
      global.document = dom.window.document;
      try { return fn(arg); } finally { global.document = before; }
    },
  };
}
const searchFor = (words) => `${SITE}advanced_search_result&search_in_description=0&keyword=${encodeURIComponent(words)}`;
const scan = (page, product) => scanProduct(product, [vendor], { fetchCandidate: (adapter, v, p) => keystone.fetchCandidate(page, v, p) });

const sedgehammer = { name: 'Sedgehammer', productName: 'Sedgehammer', quantity: '1.33 oz' };
const taurus = { name: 'Taurus SC', productName: 'Taurus SC', quantity: '78 fl oz', epaReg: '53883-279' };
const celsius = { name: 'Celsius WG', productName: 'Celsius WG', quantity: '0.625 lb', epaReg: '101563-141' };

describe('Keystone Pest Solutions reader', () => {
  test('reads our product from the search results, not a menu link or a look-alike that names it', async () => {
    const page = fakePage({ pages: {
      [searchFor('Sedgehammer')]: listPage([1042, 447]),
      [productUrl(1042)]: productPage({ title: 'Empero Herbicide - 1.33 ounces (Compare to Sedgehammer &amp; Halo 75 Herbicide)', price: base('49.95'), model: '1-2' }),
      [productUrl(447)]: productPage({ title: 'Sedgehammer Herbicide - 1.33 ounces (Replaces Prosedge, Manage)', price: base('59.95'), model: '81880-1-10163' }),
    } });
    const { verified } = await scan(page, sedgehammer);
    expect(verified).toHaveLength(1);
    expect(verified[0]).toMatchObject({ price: 59.95, availability: 'in_stock', source_url: productUrl(447) });
    expect(page.opened).not.toContain(productUrl(959));
  });

  test('a look-alike alone is not our product', async () => {
    const page = fakePage({ pages: {
      [searchFor('Sedgehammer')]: listPage([1042]),
      [productUrl(1042)]: productPage({ title: 'Empero Herbicide - 1.33 ounces (Compare to Sedgehammer)', price: base('49.95'), model: '1-2' }),
    } });
    expect((await scan(page, sedgehammer)).verified).toEqual([]);
  });

  test('opens the listing that has our size', async () => {
    const page = fakePage({ pages: {
      [searchFor('Taurus SC')]: listPage([932, 784]),
      [productUrl(932)]: productPage({ title: 'Taurus SC Insecticide - 20 Ounces (Fipronil 9.1%) Replaces Termidor', price: base('62.95'), model: '53883-279' }),
      [productUrl(784)]: productPage({ title: 'Taurus SC Insecticide - 78 Ounces (Fipronil 9.1%) Replaces Termidor', price: base('129.95'), model: '53883-279' }),
    } });
    expect((await scan(page, taurus)).verified[0]).toMatchObject({ price: 129.95, source_url: productUrl(784) });
  });

  test('a search that lands on the product page is read there, and its "Sold Out" picture is read as sold out', async () => {
    const search = searchFor('Celsius WG');
    const page = fakePage({
      lands: { [search]: productUrl(910) },
      pages: { [productUrl(910)]: productPage({ title: 'Celsius WG Herbicide - 10 ounce', price: base('189.95'), model: '432-1507', cart: SOLD_OUT }) },
    });
    const { verified, opportunity } = await scan(page, { ...celsius, baseline: { price: 400, quantity: '0.625 lb' } });
    expect(verified[0]).toMatchObject({ price: 189.95, availability: 'out_of_stock' });
    expect(opportunity.isOpportunity).toBe(false);
  });

  test('the outdated registration number shown as the model does not turn our product away', async () => {
    const page = fakePage({ pages: {
      [searchFor('Dylox 6.2')]: listPage([855]),
      [productUrl(855)]: productPage({ title: 'Dylox 6.2G Granular Insecticide - 30 Pounds', price: base('82.95'), model: '432-1308' }),
    } });
    const { verified } = await scan(page, { name: 'Dylox 6.2 G Granular Insecticide', productName: 'Dylox 6.2 G Granular Insecticide', quantity: '30 lb', epaReg: '5481-641-101563' });
    expect(verified[0]).toMatchObject({ price: 82.95, availability: 'in_stock' });
  });

  test('a sale price is the price', async () => {
    const page = fakePage({ pages: {
      [searchFor('Sedgehammer')]: listPage([447]),
      [productUrl(447)]: productPage({ title: 'Sedgehammer Herbicide - 1.33 ounces', price: '<span class="productBasePrice">$59.95</span> <span class="productSpecialPrice">$54.95</span>', model: '81880-1-10163' }),
    } });
    expect((await scan(page, sedgehammer)).verified[0].price).toBe(54.95);
  });

  test('a long catalog name that finds nothing is tried again by its first two words', async () => {
    const page = fakePage({ pages: {
      [searchFor('Taurus SC')]: listPage([784]),
      [productUrl(784)]: productPage({ title: 'Taurus SC Insecticide - 78 Ounces (Fipronil 9.1%) Replaces Termidor', price: base('129.95'), model: '53883-279' }),
    } });
    expect((await scan(page, { ...taurus, productName: 'Taurus SC Termiticide Insecticide' })).verified[0].price).toBe(129.95);
  });

  test('delivery stays an estimate, with where to check it', () => {
    expect(shippingFor({ vendorHost: 'keystonepestsolutions.com', price: 59.95 })).toMatchObject({ basis: 'estimated', note: expect.stringContaining('some items ship free') });
  });
});
