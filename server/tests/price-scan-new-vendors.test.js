// Adapter parsing for the vendors added with the delivered-price work, run against small
// trimmed copies of the real pages (fixtures/price-scan, fetched 2026-10-05). collectSnapshot
// is the in-browser scraper; jsdom stands in for the page so its selectors are exercised for real.
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const { collectSnapshot, applySizeHint } = require('../services/price-scan/adapters/base');
const diypest = require('../services/price-scan/adapters/diypest');
const forestry = require('../services/price-scan/adapters/forestry');
const shopify = require('../services/price-scan/adapters/shopify');
const { offerFromSnapshot, verifyMatch, pickVariantOffer } = require('../services/price-scan/extract');
const { shippingFor } = require('../services/price-scan/shipping-rules');
const { SHOPIFY_HOSTS } = require('../services/price-scan/adapters/shopify-hosts');

const FIX = path.join(__dirname, 'fixtures', 'price-scan');
const read = (f) => fs.readFileSync(path.join(FIX, f), 'utf8');

function snapshotOf(html, config) {
  const dom = new JSDOM(html);
  const prev = global.document;
  global.document = dom.window.document;
  try {
    return collectSnapshot({
      titleSelector: config.titleSelector,
      priceSelectors: config.priceSelectors,
      availabilitySelector: config.availabilitySelector,
      magentoVariants: !!config.magentoVariants,
      optionCardSelector: config.optionCardSelector || null,
      variantRows: config.variantRows || null,
      sizeHintSelector: config.sizeHintSelector || null,
    });
  } finally { global.document = prev; }
}

function linksOf(html, config) {
  const doc = new JSDOM(html).window.document;
  const seen = [];
  for (const s of config.productLinkSelectors) {
    for (const a of doc.querySelectorAll(s)) {
      const href = a.getAttribute('href');
      if (href && !seen.includes(href)) seen.push(href);
    }
  }
  return seen;
}

const GAL = 128; // oz-equivalents
const PT = 16;
const GAL30 = 30 * 128;

describe('DIY Pest Control adapter (Magento + Klevu)', () => {
  test('builds the /search/?q= URL', () => {
    expect(diypest.config.buildSearchUrl({ productName: 'Bifen I/T' })).toBe('https://diypestcontrol.com/search/?q=Bifen%20I%2FT');
    expect(diypest.config.buildSearchUrl({})).toBeNull();
  });

  test('reads product links from the Klevu-rendered result tiles', () => {
    const links = linksOf(read('diypest-search.html'), diypest.config);
    expect(links[0]).toBe('https://diypestcontrol.com/qp-bifenthrin-it-7-9-f');
    expect(links).toContain('https://diypestcontrol.com/agrisel-bifenthrin-pro-7-9');
    expect(links.length).toBe(4);
  });

  test('product page: size comes from the Packaging spec row, price from JSON-LD', () => {
    const snap = snapshotOf(read('diypest-product.html'), diypest.config);
    expect(snap.sizeHint).toMatch(/^1 Gallon/);
    expect(snap.title).toBe('QP Bifenthrin I/T 7.9% F Insecticide');
    applySizeHint(snap);
    expect(snap.title).toMatch(/1 Gallon/);
    const offer = offerFromSnapshot(snap, { target: { per: 'oz', amount: GAL } });
    expect(offer).toMatchObject({ price: 48.55, availability: 'in_stock' });
    // the other pack size is NOT guessed from this page
    expect(offerFromSnapshot(snap, { target: { per: 'oz', amount: PT } })).toBeNull();
  });

  test('applySizeHint leaves a title that already states a size alone', () => {
    const snap = applySizeHint({ title: 'Bifen 1 Gallon', sizeHint: '2.5 Gallon' });
    expect(snap.title).toBe('Bifen 1 Gallon');
  });

  test('verifies as the scanned product at the right size', () => {
    const snap = applySizeHint(snapshotOf(read('diypest-product.html'), diypest.config));
    const verdict = verifyMatch({ name: snap.title, text: snap.bodyText, quantity: '1 Gallon' }, { name: 'QP Bifenthrin I/T 7.9% F Insecticide', quantity: '1 gal' });
    expect(verdict.matched).toBe(true);
  });

  test('free shipping is the vendor rule (also true in the markup)', () => {
    expect(shippingFor({ vendor: { source_url: 'https://diypestcontrol.com/qp-bifenthrin-it-7-9-f' } })).toMatchObject({ amount: 0, basis: 'free' });
  });
});

describe('Forestry Distributing adapter (nopCommerce)', () => {
  test('builds the /search?q= URL', () => {
    expect(forestry.config.buildSearchUrl({ productName: 'bifenthrin' })).toBe('https://www.forestrydistributing.com/search?q=bifenthrin');
  });

  test('reads product links from the server-rendered results', () => {
    const links = linksOf(read('forestry-search.html'), forestry.config);
    expect(links[0]).toBe('/bifen-it-bifenthrin-insecticide-talstar-control-solution');
    expect(links.length).toBeGreaterThanOrEqual(3);
  });

  test('product page: one variant per size, matched by size', () => {
    const snap = snapshotOf(read('forestry-product.html'), forestry.config);
    expect(snap.variants.map((v) => v.price)).toEqual([23.95, 34.95, 44.95, 1154.95]);
    const gal = offerFromSnapshot(snap, { target: { per: 'oz', amount: GAL } });
    expect(gal).toMatchObject({ price: 44.95, fromVariant: true });
    expect(gal.quantity).toMatch(/gal/i);
    expect(offerFromSnapshot(snap, { target: { per: 'oz', amount: PT } })).toMatchObject({ price: 23.95 });
    expect(offerFromSnapshot(snap, { target: { per: 'oz', amount: GAL30 } })).toMatchObject({ price: 1154.95 });
  });

  test('a size the page does not list is not guessed (no DOM-price fallback)', () => {
    const snap = snapshotOf(read('forestry-product.html'), forestry.config);
    expect(offerFromSnapshot(snap, { target: { per: 'oz', amount: 2.5 * 128 } })).toBeNull();
  });

  test('shipping is an estimate, with the bulk surcharge at 40 lb+', () => {
    const src = 'https://www.forestrydistributing.com/x';
    expect(shippingFor({ vendor: { source_url: src }, price: 44.95, quantity: '1 gal' })).toMatchObject({ amount: 15, basis: 'estimated' });
    expect(shippingFor({ vendor: { source_url: src }, price: 90, quantity: '50 lb' }).amount).toBe(40);
  });
});

describe('Shopify additions: Golf Course Lawn Store + Gemplers', () => {
  test('both hosts are on the Shopify allowlist; spoofs fail closed', () => {
    expect(SHOPIFY_HOSTS).toEqual(expect.arrayContaining(['golfcourselawn.store', 'gemplers.com']));
    expect(shopify.baseOrigin({ website: 'https://gemplers.com' })).toBe('https://gemplers.com');
    expect(shopify.baseOrigin({ website: 'golfcourselawn.store' })).toBe('https://golfcourselawn.store');
    expect(shopify.baseOrigin({ website: 'https://gemplers.com.evil.com' })).toBeNull();
    expect(shopify.baseOrigin({ website: 'https://gemplers.com@attacker.example' })).toBeNull();
    expect(shopify.baseOrigin({ website: 'https://golfcourselawn.store.evil.com' })).toBeNull();
  });

  test('Gemplers search is client-rendered: handles come from the predictive-search JSON', () => {
    const json = JSON.parse(read('gemplers-suggest.json'));
    expect(shopify.handlesFromSuggest(json)).toEqual([
      'shockwave-1-flushing-killing-and-residual-aerosol-17oz', 'rampage-soft-bait-8-lbs', 'garlon-4-ultra-triclopyr-herbicide',
    ]);
    expect(shopify.handlesFromSuggest(null)).toEqual([]);
    expect(shopify.handlesFromSuggest({ resources: {} })).toEqual([]);
  });

  test('product .js maps to size-matched variants (Golf Course Lawn Store)', () => {
    const data = JSON.parse(read('golfcourselawn-product.json'));
    const variants = shopify.variantsFromShopify(data);
    expect(variants).toHaveLength(1);
    expect(variants[0]).toMatchObject({ price: 155.99, availabilityRaw: 'InStock' });
  });

  test('a "Default Title" product with no stated size stays unmatched: its weight is NOT a pack size', () => {
    const data = JSON.parse(read('golfcourselawn-product.json'));
    expect(data.title).not.toMatch(/\d\s*(lb|oz)/i); // fixture really has no size in the title
    expect(data.variants[0].weight).toBe(11340); // it does carry a shipping weight (25 lb) ...
    const [v] = shopify.variantsFromShopify(data);
    expect(v.size).toBe(data.title); // ... which is not used: the size source falls back to the title text
    expect(pickVariantOffer([v], { target: { per: 'oz', amount: 400 } })).toBeNull();
    expect(pickVariantOffer([v], { target: { per: 'oz', amount: 160 } })).toBeNull();
    expect(shopify.sizeFromWeightGrams).toBeUndefined(); // the weight-as-size path is gone
  });

  test('the same product with an explicit size source (Size tag) size-matches', () => {
    const data = { ...JSON.parse(read('golfcourselawn-product.json')), tags: ['Insecticide', 'Size: 25 lb'] };
    const [v] = shopify.variantsFromShopify(data);
    expect(v.size).toBe('25 lb');
    expect(pickVariantOffer([v], { target: { per: 'oz', amount: 400 } })).toMatchObject({ price: 155.99, quantity: '25 lb' });
    expect(pickVariantOffer([v], { target: { per: 'oz', amount: 160 } })).toBeNull();
  });

  test('size is also read from variant options, a Size tag and a labelled body line', () => {
    const base = { title: 'Some Product', variants: [{ id: 1, title: 'Default Title', price: 1000, available: true }] };
    expect(shopify.variantsFromShopify({ ...base, variants: [{ ...base.variants[0], option1: '2.5 Gallon' }] })[0].size).toBe('2.5 Gallon');
    expect(shopify.variantsFromShopify({ ...base, tags: ['Spec:Size:17 oz.'] })[0].size).toBe('17 oz.');
    expect(shopify.variantsFromShopify({ ...base, description: '<p>Net Weight: 10 oz. Mix 1 gallon of water.</p>' })[0].size).toBe('10 oz');
  });

  test('no derivable size -> the variant cannot size-match (never guessed)', () => {
    const data = { title: 'Mystery Granular', description: '<p>Mix 1 gallon of water per 1,000 sq ft.</p>', variants: [{ id: 1, title: 'Default Title', price: 1000, available: true, weight: 4536 }] }; // 10 lb shipping weight, not a size
    const [v] = shopify.variantsFromShopify(data);
    expect(pickVariantOffer([v], { target: { per: 'oz', amount: 128 } })).toBeNull();
    expect(pickVariantOffer([v], { target: { per: 'oz', amount: 400 } })).toBeNull();
  });

  test('end to end: fixture product with no stated size gives no sized candidate (unverified skip)', async () => {
    const data = JSON.parse(read('golfcourselawn-product.json'));
    const page = { goto: async () => {}, title: async () => 'Acelepryn G | Golf Course Lawn Store', evaluate: async () => JSON.stringify(data), $$eval: async () => [] };
    const vendor = { vendor_id: 'v1', name: 'Golf Course Lawn Store', website: 'https://golfcourselawn.store', url: 'https://golfcourselawn.store/products/acelepryn-g-insecticide-grub-and-armyworm-control' };
    const product = { name: 'Acelepryn G Insecticide', productName: 'Acelepryn G Insecticide', quantity: '25 lb' };
    const cand = await shopify.fetchCandidate(page, vendor, product);
    expect(cand === null || cand.quantity === null).toBe(true); // never a "25 lb" candidate
    if (cand) expect(verifyMatch({ name: cand.name, text: cand.text, quantity: cand.quantity }, product).matched).toBe(false);
  });

  test('end to end: fixture product with an explicit size -> verified scan candidate at the catalog size', async () => {
    const data = { ...JSON.parse(read('golfcourselawn-product.json')), tags: ['Insecticide', 'Size: 25 lb'] };
    const page = {
      goto: async () => {},
      evaluate: async () => JSON.stringify(data),
      $$eval: async () => [],
    };
    const vendor = { vendor_id: 'v1', name: 'Golf Course Lawn Store', website: 'https://golfcourselawn.store', url: 'https://golfcourselawn.store/products/acelepryn-g-insecticide-grub-and-armyworm-control' };
    const product = { name: 'Acelepryn G Insecticide', productName: 'Acelepryn G Insecticide', quantity: '25 lb' };
    const cand = await shopify.fetchCandidate(page, vendor, product);
    expect(cand).toMatchObject({ price: 155.99, quantity: '25 lb', availability: 'in_stock', vendor_id: 'v1' });
    expect(cand.source_url).toContain('golfcourselawn.store/products/acelepryn-g-insecticide-grub-and-armyworm-control');
    expect(verifyMatch({ name: cand.name, text: cand.text, quantity: cand.quantity }, product).matched).toBe(true);
    // a catalog pack the product does not come in yields no sized candidate at all
    const wrong = await shopify.fetchCandidate(page, vendor, { ...product, quantity: '10 lb' });
    expect(wrong && wrong.quantity).not.toBe('10 lb');
  });

  test('special-freight tag detection: _T true, _F false, unfamiliar freight tags fail safe', () => {
    const products = JSON.parse(read('gemplers-suggest.json')).resources.results.products;
    expect(shopify.specialFreightFromShopify(products[0])).toBe(true); // shipping_hazardous_T on the Shockwave aerosol
    expect(shopify.specialFreightFromShopify({ tags: ['shipping_hazardous_F', 'shipping_full_haz_F', 'shipping_oversize_F', 'shipping_oversize2_F', 'shipping_truck_F'] })).toBe(false);
    expect(shopify.specialFreightFromShopify({ tags: ['shipping_full_haz_T'] })).toBe(true);
    expect(shopify.specialFreightFromShopify({ tags: ['shipping_oversize_T'] })).toBe(true);
    expect(shopify.specialFreightFromShopify({ tags: ['shipping_oversize2_T'] })).toBe(true);
    expect(shopify.specialFreightFromShopify({ tags: ['shipping_truck_T'] })).toBe(true);
    expect(shopify.specialFreightFromShopify({ tags: ['shipping_ltl_freight_T'] })).toBe(true);
    expect(shopify.specialFreightFromShopify({ tags: ['Insecticide', 'Spec:Size:17 oz.'] })).toBe(false);
    expect(shopify.specialFreightFromShopify({ tags: 'shipping_truck_T,Other' })).toBe(true);
    expect(shopify.specialFreightFromShopify(null)).toBe(false);
  });

  test('shipping rules for the two stores', () => {
    const gem = (price, quantity) => shippingFor({ vendor: { source_url: 'https://gemplers.com/products/x' }, price, quantity });
    // plain "oz" is ambiguous (fluid vs weight ounce): the table amount stays, labelled an estimate
    expect(gem(33.99, '17 oz')).toMatchObject({ amount: 10.99, basis: 'estimated' });
    expect(gem(33.99, '17 oz').note).toMatch(/weight estimated/);
    expect(gem(274.99, '1 gal').basis).toBe('free_over');
    const golf = { vendor: { source_url: 'https://golfcourselawn.store/products/x' }, price: 155.99, quantity: '15 lb' };
    expect(shippingFor(golf).basis).toBe('estimated');
  });
});

describe('Shopify additions: A to Z Lawn Supply + Pest Control Superstore', () => {
  const { up } = require('../models/migrations/20261231140000_two_more_price_stores');

  test('both seeded stores are read by the Shopify reader', async () => {
    const seeded = [];
    const query = { insert: (rows) => { seeded.push(...rows); return query; }, onConflict: () => query, ignore: async () => {} };
    await up(Object.assign(() => query, { schema: { hasTable: async () => true } }));
    expect(seeded.map((store) => [store.website, store.price_scraping_enabled, shopify.baseOrigin(store)])).toEqual([
      ['https://www.atozlawnsupply.com', true, 'https://www.atozlawnsupply.com'],
      ['https://pestcontrolsuperstore.com', true, 'https://pestcontrolsuperstore.com'],
    ]);
  });

  test('shipping: free to the 48 states, or an estimate where the store names no price', () => {
    expect(shippingFor({ vendorHost: 'www.atozlawnsupply.com', price: 20, quantity: '5 lb' })).toMatchObject({ amount: 0, basis: 'free' });
    expect(shippingFor({ vendorHost: 'pestcontrolsuperstore.com', price: 20, quantity: '5 lb' })).toMatchObject({ basis: 'estimated' });
    expect(shippingFor({ vendorHost: 'pestcontrolsuperstore.com', price: 20, quantity: '5 lb' }).amount).toBeGreaterThan(0);
  });
});

describe('search wait covers every configured link selector', () => {
  function fakePage({ waitFails = true } = {}) {
    const calls = { wait: [] };
    return {
      calls,
      goto: async () => {},
      waitForSelector: async (sel, opts) => { calls.wait.push({ sel, opts }); if (waitFails) throw new Error('timeout'); },
      evaluate: async () => [],
    };
  }
  test('DIY Pest waits on Klevu tiles OR the server-rendered listing links in one wait', async () => {
    const page = fakePage();
    await diypest.fetchCandidate(page, { vendor_id: 'v', name: 'DIY Pest Control' }, { productName: 'Bifenthrin' });
    expect(page.calls.wait).toHaveLength(1);
    const { sel, opts } = page.calls.wait[0];
    expect(opts.timeout).toBe(10000);
    for (const s of diypest.config.productLinkSelectors) expect(sel.split(', ')).toContain(s);
    expect(sel).toContain('.product-item-link'); // listing page links satisfy the wait at once
  });
  test('an adapter with no link selectors falls back to the default selector', async () => {
    const { makeAdapter } = require('../services/price-scan/adapters/base');
    const a = makeAdapter({ key: 't', buildSearchUrl: () => 'https://x.example/s', searchWaitMs: 50 });
    const page = fakePage();
    await a.fetchCandidate(page, { vendor_id: 'v' }, { productName: 'x' });
    expect(page.calls.wait[0].sel).toBe('a.product-link');
  });
});

describe('collectSnapshot variant sources (Magento config, then DOM rows)', () => {
  const magentoHtml = (extra = '') => `<html><body><h1>Prod</h1>${extra}
    <script type="text/x-magento-init">{"x":{"y":{"spConfig":{
      "optionPrices":{"11":{"finalPrice":{"amount":44.5}},"12":{"finalPrice":{"amount":30},"size":"1 Pint"},"13":{"finalPrice":{"amount":9}}},
      "attributes":{"a1":{"options":[{"id":"o1","label":"1 Gallon"},{"id":"o3","label":"  "}]}},
      "index":{"11":{"a1":"o1"},"13":{"a1":"o3"}},
      "salable":{"a1":{"o1":["11"]}}}}}}</script></body></html>`;
  const cfg = { magentoVariants: true, titleSelector: 'h1', priceSelectors: [] };

  test('Magento jsonConfig: size from the option label or optionPrices.size, stock from the salable map', () => {
    const snap = snapshotOf(magentoHtml(), cfg);
    expect(snap.variants).toEqual([
      { size: '1 Gallon', price: 44.5, availabilityRaw: 'InStock', of: 3 },
      { size: '1 Pint', price: 30, availabilityRaw: null, of: 3 },
    ]); // child 13 has a blank label -> skipped, but still counted in `of`
  });

  test('a Magento variant that is not salable is OutOfStock', () => {
    const html = magentoHtml().replace('"salable":{"a1":{"o1":["11"]}}', '"salable":{"a1":{"o1":["99"]}}');
    expect(snapshotOf(html, cfg).variants[0]).toMatchObject({ size: '1 Gallon', availabilityRaw: 'OutOfStock' });
  });

  test('the Magento source wins; DOM rows are only the fallback; neither opted in -> none', () => {
    const rows = '<div class="vl"><span class="n">Prod 1 Qt.</span><span itemprop="price" content="12.5"></span></div>';
    const both = snapshotOf(magentoHtml(rows), { ...cfg, variantRows: { line: '.vl', name: '.n', price: '[itemprop="price"]' } });
    expect(both.variants.map((v) => v.size)).toEqual(['1 Gallon', '1 Pint']);
    const rowsOnly = snapshotOf(magentoHtml(rows), { ...cfg, magentoVariants: false, variantRows: { line: '.vl', name: '.n', price: '[itemprop="price"]' } });
    expect(rowsOnly.variants).toEqual([{ size: 'Prod 1 Qt.', price: 12.5, availabilityRaw: null }]);
    expect(snapshotOf(magentoHtml(rows), { ...cfg, magentoVariants: false }).variants).toEqual([]);
  });
});

describe('shopify fetchCandidate link sources and weight', () => {
  const data = () => ({ ...JSON.parse(read('golfcourselawn-product.json')), tags: ['Insecticide', 'Size: 25 lb'] });
  const vendor = { vendor_id: 'v1', name: 'Golf Course Lawn Store', website: 'https://golfcourselawn.store' };
  const product = { name: 'Acelepryn G Insecticide', productName: 'Acelepryn G Insecticide', quantity: '25 lb' };
  function pageWith({ dom = [], suggest = null }) {
    const urls = [];
    let last = '';
    return {
      urls,
      goto: async (u) => { urls.push(u); last = u; },
      $$eval: async () => dom,
      evaluate: async () => {
        if (/suggest\.json/.test(last)) return JSON.stringify(suggest);
        return JSON.stringify(data());
      },
    };
  }

  test('DOM links are used when present (suggest.json is not fetched)', async () => {
    const page = pageWith({ dom: ['/products/acelepryn-g-insecticide-grub-and-armyworm-control'] });
    const cand = await shopify.fetchCandidate(page, vendor, product);
    expect(cand.price).toBe(155.99);
    expect(page.urls.some((u) => /suggest\.json/.test(u))).toBe(false);
  });

  test('links from the page menu only -> the predictive search is asked too', async () => {
    const suggest = { resources: { results: { products: [{ handle: 'acelepryn-g-insecticide-grub-and-armyworm-control' }] } } };
    const page = pageWith({ dom: ['/products/shop-shipping-saver'], suggest });
    expect(await shopify.fetchCandidate(page, vendor, product)).toMatchObject({ price: 155.99, quantity: '25 lb' });
    expect(page.urls.some((u) => /suggest\.json/.test(u))).toBe(true);
  });

  test('a real listing under another handle still counts when the search data fails', async () => {
    const page = { ...pageWith({ dom: ['/products/syngenta-grub-control'] }), goto: async (u) => ({ status: () => (/suggest\.json/.test(u) ? 503 : 200) }) };
    expect(await shopify.fetchCandidate(page, vendor, product)).toMatchObject({ price: 155.99, quantity: '25 lb' });
  });

  test('a human check at any step ends the store: no other page is opened', async () => {
    const blocked = Object.assign(new Error('showed a human check'), { code: 'VENDOR_BLOCKED' });
    for (const [where, last] of [[/suggest\.json/, 2], [/\/products\//, 2]]) {
      const page = pageWith({ dom: where.test('/products/') ? ['/products/acelepryn-g-a', '/products/acelepryn-g-b'] : ['/products/syngenta-grub-control'] });
      const open = page.goto;
      page.goto = async (u) => { await open(u); if (where.test(u)) throw blocked; };
      await expect(shopify.fetchCandidate(page, vendor, product)).rejects.toBe(blocked);
      expect(page.urls).toHaveLength(last);
    }
  });

  test.each([['answers 403', 403, null], ['answers 429', 429, null], ['shows a human check', 200, { botCheckTitle: 'Just a moment...' }]])('a store that %s is left alone for the rest of the run', async (_name, status, check) => {
    const run = {}; // the browser context the pages of one run share
    const page = pageWith({ dom: ['/products/syngenta-grub-control'] });
    const { goto, evaluate } = page;
    const atSearch = () => /suggest\.json/.test(page.urls[page.urls.length - 1]);
    Object.assign(page, { context: () => run, goto: async (u) => { await goto(u); return { status: () => (atSearch() ? status : 200) }; }, evaluate: async () => (check && atSearch() ? check : evaluate()) });
    await expect(shopify.fetchCandidate(page, vendor, product)).rejects.toMatchObject({ code: 'VENDOR_BLOCKED' });
    expect(page.urls).toHaveLength(2);
    await expect(shopify.fetchCandidate(page, vendor, product)).rejects.toMatchObject({ code: 'VENDOR_BLOCKED' });
    expect(page.urls).toHaveLength(2); // the next product opened nothing
  });

  test('search data that is not there (404) is a failed read, not "no match"', async () => {
    const page = pageWith({ dom: [], suggest: { status: 404 } });
    const { goto } = page;
    page.goto = async (u) => { await goto(u); return { status: () => (/suggest\.json/.test(u) ? 404 : 200) }; };
    await expect(shopify.fetchCandidate(page, vendor, product)).rejects.toThrow('404');
  });

  test('our product in another size is kept when the search data fails', async () => {
    const page = { ...pageWith({ dom: ['/products/syngenta-grub-control'] }), goto: async (u) => ({ status: () => (/suggest\.json/.test(u) ? 503 : 200) }) };
    const found = await shopify.fetchCandidate(page, vendor, { ...product, quantity: '50 lb', packSizeValue: null });
    expect(found.other_packs).toEqual([expect.objectContaining({ price: 155.99, quantity: '25 lb' })]);
  });

  test('a listing priced $0 is no price', async () => {
    const free = { ...data(), variants: data().variants.map((v) => ({ ...v, price: 0 })) };
    const page = { ...pageWith({ dom: ['/products/acelepryn-g-insecticide-grub-and-armyworm-control'] }), evaluate: async () => JSON.stringify(free) };
    expect(await shopify.fetchCandidate(page, vendor, product)).toBeNull();
  });

  test('menu links do not hide a search that failed: it is a failed read, not "no match"', async () => {
    const page = { ...pageWith({ dom: ['/products/shop-shipping-saver'] }), evaluate: async () => 'not a product', goto: async (u) => ({ status: () => (/suggest\.json/.test(u) ? 503 : 200) }) };
    await expect(shopify.fetchCandidate(page, vendor, product)).rejects.toThrow('503');
  });

  test('no DOM links -> falls back to the predictive-search handles', async () => {
    const suggest = { resources: { results: { products: [{ handle: 'acelepryn-g-insecticide-grub-and-armyworm-control' }] } } };
    const page = pageWith({ dom: [], suggest });
    const cand = await shopify.fetchCandidate(page, vendor, product);
    expect(cand).toMatchObject({ price: 155.99, quantity: '25 lb' });
    expect(page.urls.some((u) => /suggest\.json/.test(u))).toBe(true);
  });

  test('neither source finds anything -> null', async () => {
    const page = pageWith({ dom: [], suggest: { resources: {} } });
    expect(await shopify.fetchCandidate(page, vendor, product)).toBeNull();
  });

  test('suggest.json failing is a fetch error, not "no results"', async () => {
    const asPage = (fail) => {
      const page = pageWith({ dom: [], suggest: null });
      const goto = page.goto;
      page.goto = async (u) => { await goto(u); if (/suggest\.json/.test(u)) return fail(u); return undefined; };
      return page;
    };
    // timeout / network error
    await expect(shopify.fetchCandidate(asPage(() => { throw new Error('Timeout 20000ms exceeded'); }), vendor, product)).rejects.toThrow(/Timeout/);
    // HTTP error status
    await expect(shopify.fetchCandidate(asPage(() => ({ status: () => 503 })), vendor, product)).rejects.toThrow(/HTTP 503/);
    // bad JSON body (an HTML error page)
    const badJson = pageWith({ dom: [], suggest: null });
    badJson.evaluate = async () => '<html>Bad gateway</html>';
    await expect(shopify.fetchCandidate(badJson, vendor, product)).rejects.toThrow();
  });

  test('a failing scan surfaces as fetch_error through scanProduct, a clean empty search as no_candidate', async () => {
    const { scanProduct } = require('../services/price-scan/scanner');
    const failing = pageWith({ dom: [], suggest: null });
    failing.evaluate = async () => 'not json';
    const run = (page) => scanProduct(product, [vendor], { fetchCandidate: (adapter, v, p) => shopify.fetchCandidate(page, v, p) });
    expect((await run(failing)).skipped[0]).toMatchObject({ reason: 'fetch_error' });
    expect((await run(pageWith({ dom: [], suggest: { resources: { results: { products: [] } } } }))).skipped[0]).toMatchObject({ reason: 'no_candidate' });
  });

  test('a DOM source that succeeded with links never needs suggest.json (its failure is irrelevant)', async () => {
    const page = pageWith({ dom: ['/products/acelepryn-g-insecticide-grub-and-armyworm-control'], suggest: null });
    expect((await shopify.fetchCandidate(page, vendor, product)).price).toBe(155.99);
  });

  test('the candidate carries the priced variant weight in pounds (25 lb from 11340 g)', async () => {
    const page = pageWith({ dom: ['/products/acelepryn-g-insecticide-grub-and-armyworm-control'] });
    const cand = await shopify.fetchCandidate(page, vendor, product);
    expect(cand.weight_lb).toBeCloseTo(25, 3);
  });

  test('state restriction tag: any RESTR: list containing FL (case-insensitive) is a Florida restriction', () => {
    const products = JSON.parse(read('gemplers-suggest.json')).resources.results.products;
    expect(shopify.restrictedInFlorida(products[0])).toBe(false); // RESTR:AK, RESTR:HI only
    expect(shopify.restrictedInFlorida({ tags: ['RESTR:FL'] })).toBe(true);
    expect(shopify.restrictedInFlorida({ tags: ['restr:fl'] })).toBe(true);
    expect(shopify.restrictedInFlorida({ tags: ['RESTR:AK,FL,HI'] })).toBe(true);
    expect(shopify.restrictedInFlorida({ tags: ['RESTR: NY, FL'] })).toBe(true);
    expect(shopify.restrictedInFlorida({ tags: 'Other,RESTR:FL' })).toBe(true);
    expect(shopify.restrictedInFlorida({ tags: ['RESTR:AK', 'RESTR:HI', 'RESTR:FLX', 'Spec:FL'] })).toBe(false);
    expect(shopify.restrictedInFlorida(null)).toBe(false);
  });

  test('a RESTR:FL candidate is "restricted": never ranked, never an opportunity, never reported', async () => {
    const { findOpportunity } = require('../services/price-scan/compare');
    const { buildReportItem } = require('../services/price-scan/scanner');
    const gemProduct = JSON.parse(read('gemplers-suggest.json')).resources.results.products[0];
    const base = JSON.parse(read('golfcourselawn-product.json'));
    const mk = (tags) => ({ goto: async () => {}, evaluate: async () => JSON.stringify({ ...base, tags: [...tags, 'Size: 25 lb'] }), $$eval: async () => [] });
    const gemVendor = { ...vendor, website: 'https://gemplers.com', url: 'https://gemplers.com/products/acelepryn-g-insecticide-grub-and-armyworm-control' };
    const ok = await shopify.fetchCandidate(mk(gemProduct.tags.filter((t) => /^RESTR/.test(t))), gemVendor, product); // AK/HI only
    expect(ok.availability).toBe('in_stock');
    const restricted = await shopify.fetchCandidate(mk([...gemProduct.tags.filter((t) => /^RESTR/.test(t)), 'RESTR:FL']), gemVendor, product);
    expect(restricted).toMatchObject({ availability: 'restricted', price: 155.99 });
    const baseline = { price: 400, quantity: '25 lb', vendor: 'SiteOne' };
    const opp = findOpportunity(baseline, [restricted]);
    expect(opp.best).toBeNull();
    expect(opp.isOpportunity).toBe(false);
    expect(findOpportunity(baseline, [ok]).isOpportunity).toBe(true); // same item, not restricted, would win
    expect(buildReportItem({ product_id: 'p' }, restricted)).toBeNull();
  });

  test.each([
    [['shipping_hazardous_T'], true], [['shipping_oversize_T'], true], [['shipping_oversize2_T'], true],
    [['shipping_truck_T'], true], [['shipping_truck_F', 'shipping_oversize_F', 'shipping_hazardous_F'], false],
  ])('the candidate carries the special-freight flag from tags %j -> %s, and shipping follows', async (tags, expected) => {
    const base = JSON.parse(read('golfcourselawn-product.json'));
    const page = { goto: async () => {}, evaluate: async () => JSON.stringify({ ...base, tags: [...tags, 'Size: 25 lb'] }), $$eval: async () => [] };
    const gemVendor = { ...vendor, website: 'https://gemplers.com', url: 'https://gemplers.com/products/acelepryn-g-insecticide-grub-and-armyworm-control' };
    const cand = await shopify.fetchCandidate(page, gemVendor, product);
    expect(cand.special_freight).toBe(expected);
    const { shippingOfCandidate } = require('../services/price-scan/compare');
    // $155.99 is over the $149 threshold: firm free_over unless a special-freight tag is present
    expect(shippingOfCandidate(cand).basis).toBe(expected ? 'estimated' : 'free_over');
  });

  test('a real listing weight makes a Gemplers weight-table price firm; none keeps it an estimate', () => {
    const src = { source_url: 'https://gemplers.com/products/x' };
    expect(shippingFor({ vendor: src, price: 30, quantity: '1 gal', weightLb: 4 })).toMatchObject({ amount: 10.99, basis: 'weight_table' });
    expect(shippingFor({ vendor: src, price: 30, quantity: '1 gal' }).basis).toBe('estimated');
  });
});
