// The order link on a line a person added comes from the shown vendor's saved price row, read at list time. Real
// queries against the migrated schema; fixtures live in a rolled-back transaction.
const SKIP = !process.env.DATABASE_URL;
const { randomUUID } = require('crypto');
const knex = require('knex');

let mockConn;
jest.mock('../models/db', () => {
  const proxy = (...args) => mockConn(...args);
  proxy.raw = (...args) => mockConn.raw(...args);
  Object.defineProperty(proxy, 'schema', { get: () => mockConn.schema });
  return proxy;
});

const { listRestockRequests } = require('../services/inventory-restock-queue');

(SKIP ? describe.skip : describe)('order links on the restock list', () => {
  let pool;
  let vendors;
  beforeAll(() => { pool = knex({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 1 } }); });
  afterAll(() => pool.destroy());
  beforeEach(async () => {
    mockConn = await pool.transaction();
    vendors = {};
    for (const [name, website] of [['SiteOne', 'https://www.siteone.com'], ['Amazon', 'https://www.amazon.com'], ['DoMyOwn', 'https://www.domyown.com'], ['Corner Store Test', 'https://corner.example']]) {
      const row = await mockConn('vendors').where({ name }).first('id')
        || (await mockConn('vendors').insert({ name, website }).returning('id'))[0];
      vendors[name] = row.id;
      await mockConn('vendors').where({ id: row.id }).update({ website });
    }
  });
  afterEach(() => mockConn.rollback());

  async function line({ best = 'SiteOne', vendor = null, prices = {}, metadata = {} }, options = {}) {
    const [product] = await mockConn('products_catalog').insert({ name: `Test Mix 5% ${randomUUID()}`, active: true, best_vendor: best }).returning(['id', 'name']);
    for (const [name, price] of Object.entries(prices)) await mockConn('vendor_pricing').insert({ product_id: product.id, vendor_id: vendors[name], price: 10, ...price });
    await mockConn('product_restock_requests').insert({ product_id: product.id, status: 'open', priority: 'normal', vendor, metadata: JSON.stringify(metadata), source: 'admin_order_screen' });
    const { requests } = await listRestockRequests({ productId: product.id, ...options });
    expect(requests).toHaveLength(1);
    return { ...requests[0], product };
  }
  const SITEONE = { vendor_sku: 'S-100', vendor_product_url: 'https://www.siteone.com/p/100' };

  test('a hand-added line shows the saved page and part number, and nothing of it to a technician', async () => {
    expect(await line({ prices: { SiteOne: SITEONE } })).toMatchObject({
      vendor: 'SiteOne', vendorSku: 'S-100', vendorProductUrl: 'https://www.siteone.com/p/100', vendorSearchUrl: null,
    });
    expect(await line({ prices: { SiteOne: SITEONE } }, { officeDetail: false })).toMatchObject({
      vendor: null, vendorSku: null, vendorProductUrl: null, vendorSearchUrl: null,
    });
  });

  test("the vendor on the line decides, never the best vendor's link", async () => {
    const both = { SiteOne: SITEONE, DoMyOwn: { vendor_product_url: 'https://www.domyown.com/x-p-1.html' } };
    expect(await line({ vendor: 'domyown', prices: both })).toMatchObject({ vendorSku: null, vendorProductUrl: 'https://www.domyown.com/x-p-1.html' });
    const none = await line({ vendor: 'DoMyOwn', prices: { SiteOne: SITEONE } });
    expect(none).toMatchObject({ vendorSku: null, vendorProductUrl: null });
    expect(none.vendorSearchUrl).toBe(`https://www.domyown.com/search?w=${encodeURIComponent(none.product.name)}`);
    expect(await line({ vendor: 'Nobody Knows', prices: both })).toMatchObject({ vendorSku: null, vendorProductUrl: null, vendorSearchUrl: null });
  });

  test('with no saved page a search is offered in its own field, else the front page', async () => {
    expect(await line({ prices: { SiteOne: { vendor_sku: 'S 1/2' } } })).toMatchObject({
      vendorSku: 'S 1/2', vendorProductUrl: null, vendorSearchUrl: 'https://www.siteone.com/en/search?text=S%201%2F2',
    });
    expect(await line({ best: 'Amazon', prices: { Amazon: { vendor_sku: 'B0TEST0001' } } })).toMatchObject({ vendorSearchUrl: 'https://www.amazon.com/dp/B0TEST0001' });
    expect(await line({ best: 'Corner Store Test' })).toMatchObject({ vendorProductUrl: null, vendorSearchUrl: 'https://corner.example' });
  });

  test('an inactive price row is not used, and what automatic ordering saved wins', async () => {
    expect(await line({ prices: { SiteOne: { ...SITEONE, is_active: false } } })).toMatchObject({ vendorSku: null, vendorProductUrl: null });
    expect(await line({ vendor: 'SiteOne', prices: { SiteOne: SITEONE }, metadata: { vendorSku: 'R-9', vendorProductUrl: 'https://www.siteone.com/p/9' } }))
      .toMatchObject({ vendorSku: 'R-9', vendorProductUrl: 'https://www.siteone.com/p/9' });
  });
});
