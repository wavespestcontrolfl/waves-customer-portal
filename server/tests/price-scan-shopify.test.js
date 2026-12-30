const { variantsFromShopify, handleOf, baseOrigin, sizeFromPageTitle, oneLinkPerProduct, fetchCandidate } = require('../services/price-scan/adapters/shopify');
const { pickVariantOffer } = require('../services/price-scan/extract');
const { selectAdapterKey, getAdapter } = require('../services/price-scan/adapters/registry');

describe('shopify variantsFromShopify', () => {
  test('maps cents->dollars, size from variant title, stock from available, carries variant id', () => {
    const data = { title: 'Bifen 7.9F Select', variants: [
      { id: 111, title: '1 Gallon', price: 4450, available: true },
      { id: 222, title: '1 Pint', price: 3500, available: false },
    ] };
    expect(variantsFromShopify(data)).toEqual([
      { size: '1 Gallon', price: 44.5, availabilityRaw: 'InStock', id: 111 },
      { size: '1 Pint', price: 35.0, availabilityRaw: 'OutOfStock', id: 222 },
    ]);
  });
  test('pickVariantOffer preserves the matched variant id (for variant-specific proof URLs)', () => {
    const v = variantsFromShopify({ title: 'Bifen 7.9F', variants: [
      { id: 111, title: '1 Gallon', price: 4450, available: true },
      { id: 222, title: '1 Pint', price: 3500, available: true },
    ] });
    expect(pickVariantOffer(v, { target: { per: 'oz', amount: 128 } })).toMatchObject({ price: 44.5, quantity: '1 Gallon', variantId: 111 });
  });
  test('single "Default Title" variant borrows the size from the product title', () => {
    const data = { title: 'Dominion 2L - 27.5 oz', variants: [{ title: 'Default Title', price: 5999, available: true }] };
    expect(variantsFromShopify(data)[0]).toMatchObject({ size: 'Dominion 2L - 27.5 oz', price: 59.99 });
  });
  test('feeds pickVariantOffer end-to-end (Bifen 1 gallon)', () => {
    const v = variantsFromShopify({ title: 'Bifen 7.9F', variants: [{ title: '1 Gallon', price: 4450, available: true }, { title: '1 Pint', price: 3500, available: true }] });
    expect(pickVariantOffer(v, { target: { per: 'oz', amount: 128 } })).toMatchObject({ price: 44.5, quantity: '1 Gallon' });
  });
});

describe('a pack size stated only in the page title', () => {
  const GALLON = 4536; // grams
  test('a bare "Gallons" is one gallon only when the listing weighs what one gallon weighs', () => {
    expect(sizeFromPageTitle('Zorvex TC Insecticide | Gallons', GALLON)).toBe('1 gallon');
    expect(sizeFromPageTitle('Zorvex TC Insecticide | Pint', 540)).toBe('1 pint');
    expect(sizeFromPageTitle('Zorvex TC Insecticide | Gallons', 11340)).toBeNull(); // 25 lb: more than one gallon
    expect(sizeFromPageTitle('Zorvex TC Insecticide | Gallons', 0)).toBeNull();
    expect(sizeFromPageTitle('Zorvex SC | 2.5 Gallons', 11340)).toBe('2.5 Gallon');
    expect(sizeFromPageTitle('Zorvex TC Insecticide', GALLON)).toBeNull();
  });
  test.each(['Quarts & Gallons', '1 Pint & 1 Gallon', '1 Gallon, 2.5 Gallon', '1 & 2.5 Gallons', '1 or 2.5 gal'])('a title that names several sizes (%s) names none', (sizes) => {
    expect(sizeFromPageTitle(`Zorvex XTS 7.9% | ${sizes}`, GALLON)).toBeNull();
  });
  test.each([['4 x 30 gram', '4 x 30 gram'], ['2 1/2 Gallons', '2 1/2 Gallon'], ['27.5 fl oz', '27.5 fl oz']])('one size (%s) still counts', (stated, size) => {
    expect(sizeFromPageTitle(`Zorvex XTS 7.9% | ${stated}`, GALLON)).toBe(size);
  });

  const store = { vendor_id: 'v1', name: 'Store', website: 'https://chemicalwarehouse.com' };
  const product = { name: 'Zorvex TC Insecticide', productName: 'Zorvex TC Insecticide', quantity: '1 gal' };
  const listing = { title: 'Zorvex TC Insecticide', description: '', tags: [], variants: [{ id: 7, title: 'Default Title', price: 8995, available: true, weight: GALLON }] };
  const storePage = ({ data = listing, status = 200, visited = [] } = {}) => ({
    goto: async (url) => { visited.push(url); return { status: () => (url.endsWith('.js') ? status : 200) }; },
    title: async () => 'Zorvex TC Insecticide | Gallons',
    evaluate: async () => (status === 200 ? JSON.stringify(data) : 'slow down'),
    $$eval: async () => ['/products/zorvex-tc?_pos=1', '/products/zorvex-tc?variant=7', '/collections/pest/products/zorvex-tc'],
  });

  test('the reader opens the page once for its size and returns a priced gallon', async () => {
    const visited = [];
    expect(await fetchCandidate(storePage({ visited }), store, product)).toMatchObject({ price: 89.95, quantity: '1 gallon' });
    expect(visited.filter((url) => url.endsWith('/products/zorvex-tc'))).toHaveLength(1);
  });
  test('the other pack sizes of the page come along, each with its own link; a page without our size still gives them', async () => {
    const sized = (id, title, price) => ({ id, title, price, available: true, weight: 1000 });
    const data = { ...listing, variants: [sized(1, '1 Pint', 2500), sized(2, '1 Gallon', 8995), sized(3, '2.5 Gallon', 19900), sized(4, '2.5 Gallon', 18900)] };
    const packsOf = (candidate) => candidate.other_packs.map((pack) => [pack.quantity, pack.price, pack.source_url.split('=')[1]]);
    const found = await fetchCandidate(storePage({ data }), store, product);
    expect([found.quantity, found.price]).toEqual(['1 Gallon', 89.95]);
    expect(packsOf(found)).toEqual([['1 Pint', 25, '1'], ['2.5 Gallon', 189, '4']]);
    const without = await fetchCandidate(storePage({ data: { ...data, variants: data.variants.slice(2) } }), store, product);
    expect(packsOf(without)).toEqual([['2.5 Gallon', 189, '4']]);
  });
  test('a listing that is another product is not opened', async () => {
    const visited = [];
    await fetchCandidate(storePage({ visited, data: { ...listing, title: 'Quilbar Fungicide' } }), store, product);
    expect(visited.some((url) => url.endsWith('/products/zorvex-tc'))).toBe(false);
  });
  test('a store that says "too many requests" is a failed read, not "not sold here"', async () => {
    await expect(fetchCandidate(storePage({ status: 429 }), store, product)).rejects.toThrow('HTTP 429');
  });
  test('one product under several links is one candidate', () => {
    expect(oneLinkPerProduct(['/products/a?_pos=1', '/products/a?variant=2', '/collections/x/products/a', '/products/b'])).toEqual(['/products/a?_pos=1', '/products/b']);
  });
});

describe('shopify handleOf / baseOrigin', () => {
  test('handleOf pulls the product handle from absolute or relative URLs', () => {
    expect(handleOf('/products/bifen-i-t')).toBe('bifen-i-t');
    expect(handleOf('https://chemicalwarehouse.com/products/bifen-i-t?variant=1')).toBe('bifen-i-t');
    expect(handleOf('/collections/x')).toBeNull();
  });
  test('baseOrigin derives the storefront origin from website or url', () => {
    expect(baseOrigin({ website: 'https://chemicalwarehouse.com/' })).toBe('https://chemicalwarehouse.com');
    expect(baseOrigin({ url: 'https://seedbarn.com/products/x' })).toBe('https://seedbarn.com');
    expect(baseOrigin({})).toBeNull();
  });
  test('baseOrigin assumes https for a bare host (operator-editable website)', () => {
    expect(baseOrigin({ website: 'chemicalwarehouse.com' })).toBe('https://chemicalwarehouse.com');
    expect(baseOrigin({ website: 'www.seedbarn.com/' })).toBe('https://www.seedbarn.com');
  });
  test('baseOrigin FAILS CLOSED on non-allowlisted / spoofed hosts (SSRF guard)', () => {
    // userinfo spoof: real host is attacker.example
    expect(baseOrigin({ website: 'https://chemicalwarehouse.com@attacker.example' })).toBeNull();
    expect(baseOrigin({ website: 'https://attacker.example' })).toBeNull();
    expect(baseOrigin({ website: 'https://chemicalwarehouse.com.evil.com' })).toBeNull(); // suffix spoof
    expect(baseOrigin({ url: 'http://169.254.169.254/' })).toBeNull(); // metadata endpoint
  });
});

describe('registry resolves Shopify stores to the shopify adapter', () => {
  test('by website host', () => {
    expect(selectAdapterKey({ name: 'Chemical Warehouse', website: 'https://chemicalwarehouse.com' })).toBe('shopify');
    expect(selectAdapterKey({ name: 'Seed World USA', website: 'https://www.seedworldusa.com' })).toBe('shopify');
    expect(getAdapter('shopify').key).toBe('shopify');
  });
  test('by url host (subdomain ok)', () => {
    expect(selectAdapterKey({ url: 'https://www.seedbarn.com/products/x' })).toBe('shopify');
  });
  test('unknown store still falls back to generic', () => {
    expect(selectAdapterKey({ name: 'Some Co', website: 'https://example.com' })).toBe('generic');
  });
  test('spoofed/non-allowlisted hosts route to generic, NOT shopify (SSRF first layer)', () => {
    // raw substring would have matched the old regex; parsed host must not
    expect(selectAdapterKey({ website: 'https://chemicalwarehouse.com.evil.com' })).toBe('generic'); // suffix spoof
    expect(selectAdapterKey({ url: 'https://chemicalwarehouse.com@127.0.0.1/' })).toBe('generic'); // userinfo spoof
    expect(selectAdapterKey({ name: 'chemicalwarehouse.com deals' })).toBe('generic'); // name must never select a scraper
  });
});
