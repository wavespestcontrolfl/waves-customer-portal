// Admin audit 12-19, the Inventory > Products search against real PostgreSQL (one rolled-back transaction per test):
// which rows a word finds for each role, that a vendor match never repeats a product, and that typing a category
// finds everything the removed category dropdown listed. Synthetic rows only.
// CI runs a DB suite only when it carries this exact line (tests.yml greps for it).
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
let mockConnection;
jest.mock('../models/db', () => new Proxy((...args) => mockConnection(...args), {
  get(_target, key) {
    const value = mockConnection?.[key];
    return typeof value === 'function' ? value.bind(mockConnection) : value;
  },
}));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: jest.fn(), requireTechOrAdmin: jest.fn(), requireAdmin: jest.fn(),
}));

postgres('Inventory product search (live Postgres)', () => {
  jest.setTimeout(90000);
  let database;
  let trx;
  let router;

  beforeAll(async () => {
    const target = new URL(process.env.DATABASE_URL);
    // This worktree's OWN QA database, never another checkout's, or CI's database
    // (same guard as pricing-engine-pest-price-rows-postgres.test.js).
    const worktreeId = String(process.env.WAVES_WORKTREE_ID || '').replaceAll('-', '');
    const privateQa = process.env.WAVES_LOCAL_DEV === '1' && /^[a-f0-9]{32}$/.test(worktreeId) && target.pathname === `/waves_qa_${worktreeId}`;
    const ci = process.env.CI === 'true' && ['localhost', '127.0.0.1'].includes(target.hostname) && target.pathname === '/waves_test';
    if (!privateQa && !ci) throw new Error("Use this worktree's private QA database or the isolated CI database");
    if (target.search) throw new Error('DATABASE_URL must not carry query parameters');
    database = require('knex')({
      client: 'pg',
      connection: {
        host: target.hostname,
        port: target.port ? Number(target.port) : undefined,
        user: decodeURIComponent(target.username) || undefined,
        password: decodeURIComponent(target.password) || undefined,
        database: target.pathname.slice(1),
      },
      pool: { min: 0, max: 2 },
    });
    router = require('../routes/admin-inventory');
  });
  afterAll(async () => { await database?.destroy(); });
  beforeEach(async () => {
    trx = await database.transaction();
    mockConnection = trx;
  });
  afterEach(async () => { await trx.rollback(); });

  async function search(query, techRole = 'admin') {
    const layer = router.stack.find((l) => l.route?.path === '/' && l.route.methods.get);
    const res = { json: jest.fn((body) => { res.body = body; return res; }) };
    const next = jest.fn();
    await layer.route.stack[0].handle({ query: { limit: '1000', ...query }, params: {}, techRole }, res, next);
    if (next.mock.calls[0]?.[0]) throw next.mock.calls[0][0];
    return { names: res.body.products.map((p) => p.name), total: res.body.total, products: res.body.products };
  }
  async function addProduct(name, fields = {}) {
    const [product] = await trx('products_catalog').insert({ name, category: 'Zzother', active: true, tech_selectable: true, ...fields }).returning('*');
    return product;
  }
  async function addPrice(product, vendorName, fields = {}) {
    const [vendor] = await trx('vendors').insert({ name: vendorName, active: true }).returning('*');
    await trx('vendor_pricing').insert({ product_id: product.id, vendor_id: vendor.id, price: 12.5, quantity: '1 gal', ...fields });
  }

  test.each([
    ['active_ingredient', 'Zzthrin 7.9%', 'zzthrin'], ['category', 'Zzfungicide', 'zzfungi'], ['subcategory', 'Zzcurative', 'zzcurative'],
    ['formulation', 'Zzgranular', 'ZZGRANULAR'], ['moa_group', 'Zz11', 'zz11'], ['epa_reg_number', '98765-43210', '98765-43210'],
  ])('%s finds the product for a technician and an admin', async (column, value, typed) => {
    await addProduct('Synthetic Found', { [column]: value });
    await addProduct('Synthetic Other');
    for (const role of ['technician', 'admin']) expect(await search({ search: typed }, role)).toMatchObject({ names: ['Synthetic Found'], total: 1 });
  });

  test('SKU, vendor and vendor SKU find the product for an admin only', async () => {
    const product = await addProduct('Synthetic Found', { sku: 'ZZSKU-1' });
    await addPrice(product, 'Zzvendor Supply', { vendor_sku: 'ZZITEM-9' });
    for (const typed of ['zzsku-1', 'zzvendor', 'zzitem-9']) {
      expect(await search({ search: typed })).toMatchObject({ names: ['Synthetic Found'], total: 1 });
      expect(await search({ search: typed }, 'technician')).toMatchObject({ names: [], total: 0 });
    }
  });

  test('a product sold by two matching vendors is listed and counted once', async () => {
    const product = await addProduct('Synthetic Found');
    await addPrice(product, 'Zzvendor North');
    await addPrice(product, 'Zzvendor South');
    expect(await search({ search: 'zzvendor' })).toMatchObject({ names: ['Synthetic Found'], total: 1 });
  });

  test('a vendor whose price is still a review placeholder finds nothing', async () => {
    const product = await addProduct('Synthetic Hidden');
    await addPrice(product, 'Zzvendor Pending', { price: null, price_amount: null, is_active: false });
    expect(await search({ search: 'zzvendor' })).toMatchObject({ names: [], total: 0 });
  });

  test('every word must match, in any order, and a match on the name lists first', async () => {
    await addProduct('Zzarena 50 WDG');
    await addProduct('Aardvark Bait', { category: 'Zzarena', formulation: 'WDG 50' });
    await addProduct('Zzarena 25');
    expect((await search({ search: 'zzarena 50' })).names).toEqual(['Zzarena 50 WDG', 'Aardvark Bait']);
    expect((await search({ search: '50 zzarena' })).names.sort()).toEqual(['Aardvark Bait', 'Zzarena 50 WDG']);
  });

  test('typing a category finds every product the old category dropdown listed for it', async () => {
    const categories = await trx('products_catalog').whereNotNull('category').whereNull('merged_into_id').select('category').count('* as n').groupBy('category');
    expect(categories.length).toBeGreaterThan(3);
    for (const { category, n } of categories) {
      const { products } = await search({ search: category });
      expect([category, products.filter((p) => p.category === category).length]).toEqual([category, Number(n)]);
    }
  });

  test('a linked product lists first, wherever its name falls; an inactive one says so', async () => {
    const linked = await addProduct('Zzz Last By Name', { active: false });
    const { products } = await search({ productId: linked.id, limit: '5' });
    expect(products[0]).toMatchObject({ id: linked.id, active: false });
    expect(products[1].active).toBe(true);
    expect((await search({ productId: 'not-a-uuid', limit: '5' })).products[0].id).not.toBe(linked.id);
  });

  test('the Products list leaves out a switched-off product with no stock; a search, a link or stock still shows it', async () => {
    const off = await addProduct('Zzoff Empty', { active: false });
    await addProduct('Zzoff Zero', { active: false, inventory_on_hand: 0 });
    await addProduct('Zzoff Stocked', { active: false, inventory_on_hand: 4, low_stock_threshold: 9 });
    await addProduct('Zzon Low', { inventory_on_hand: 1, low_stock_threshold: 9 });
    const zz = (names) => names.filter((name) => /^Zzo/.test(name));
    expect(zz((await search({ listed: '1' })).names)).toEqual(['Zzoff Stocked', 'Zzon Low']);
    expect(zz((await search({ listed: '1', productId: off.id })).names)).toEqual(['Zzoff Empty', 'Zzoff Stocked', 'Zzon Low']);
    expect((await search({ listed: '1', search: 'zzoff' })).names).toHaveLength(3);
    expect(zz((await search({})).names)).toHaveLength(4);
    expect(zz((await search({ listed: '1', stock: 'low' })).names)).toEqual(['Zzon Low']);

    const layer = router.stack.find((l) => l.route?.path === '/stats' && l.route.methods.get);
    const res = { json: jest.fn() };
    await layer.route.stack[0].handle({ query: {}, params: {}, techRole: 'admin' }, res, (err) => { throw err; });
    const { products } = res.json.mock.calls[0][0];
    expect(products.total).toBe((await search({ listed: '1' })).total);
    expect(products.lowStock).toBe((await search({ listed: '1', stock: 'low' })).total);
  });

  test('Archived still lists an archived product, which is switched off with no stock', async () => {
    await addProduct('Zzarchived', { active: false, archived_at: new Date() });
    expect((await search({ listed: '1', stock: 'archived' })).names).toContain('Zzarchived');
    expect((await search({ listed: '1' })).names).not.toContain('Zzarchived');
  });
});
