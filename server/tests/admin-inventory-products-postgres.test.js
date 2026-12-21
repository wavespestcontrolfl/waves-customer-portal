// Admin audit 12-19, Inventory > Products against real PostgreSQL (one rolled-back transaction per test): what a
// delete takes with it and what a counted total saves. A mock cannot show that the foreign keys cascade, or that a
// refused delete keeps the vendor prices. Synthetic rows only.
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

postgres('Inventory products (live Postgres)', () => {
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

  async function call(method, path, req = {}) {
    const layer = router.stack.find((l) => l.route?.path === path && l.route.methods[method]);
    const res = { statusCode: 200, status: jest.fn((code) => { res.statusCode = code; return res; }), json: jest.fn((body) => { res.body = body; return res; }) };
    const next = jest.fn();
    await layer.route.stack[0].handle({ params: {}, query: {}, body: {}, techRole: 'admin', technicianId: null, ...req }, res, next);
    if (next.mock.calls[0]?.[0]) throw next.mock.calls[0][0];
    return res;
  }
  async function addProduct(fields = {}) {
    const [product] = await trx('products_catalog').insert({
      name: 'Synthetic Audit Herbicide', category: 'Herbicide', active: true, inventory_unit: 'oz', inventory_on_hand: 10, ...fields,
    }).returning('*');
    return product;
  }
  async function addPrice(product, vendorFields = {}, priceFields = {}) {
    const [vendor] = await trx('vendors').insert({ name: 'Synthetic Audit Supply', active: true, ...vendorFields }).returning('*');
    const [price] = await trx('vendor_pricing').insert({ product_id: product.id, vendor_id: vendor.id, price: 12.5, quantity: '1 gal', ...priceFields }).returning('*');
    return price;
  }
  const addMovement = (product, fields = {}) => trx('product_inventory_movements').insert({
    product_id: product.id, movement_type: 'restock', quantity: 5, unit: 'oz', stock_before: 5, stock_after: 10, metadata: {}, ...fields,
  });
  const countOf = async (table, productId) => Number((await trx(table).where({ product_id: productId }).count('* as n').first()).n);
  const exists = async (product) => Boolean(await trx('products_catalog').where({ id: product.id }).first('id'));
  const remove = (product) => call('delete', '/:id', { params: { id: product.id } });

  test('a refused delete keeps the product, its stock history and its vendor prices', async () => {
    const product = await addProduct();
    await addPrice(product);
    await addMovement(product);
    const res = await remove(product);
    expect(res.statusCode).toBe(409);
    expect(res.body.error).toBe('Synthetic Audit Herbicide has stock movements. Deleting it would lose them, so it was not deleted.');
    expect(await exists(product)).toBe(true);
    expect(await countOf('vendor_pricing', product.id)).toBe(1);
    expect(await countOf('product_inventory_movements', product.id)).toBe(1);
  });

  test('a product added by mistake (only its opening count) is deleted with its prices', async () => {
    const product = await addProduct();
    await addPrice(product);
    await addMovement(product, { movement_type: 'correction', stock_before: 0, metadata: { source: 'admin_product_create', reason: 'Initial stock' } });
    const res = await remove(product);
    expect(res.body).toEqual({ success: true });
    expect(await exists(product)).toBe(false);
    expect(await countOf('vendor_pricing', product.id)).toBe(0);
  });

  // A person types an adjustment's reason, so the words alone never make a row an opening count.
  test.each([
    ['a typed adjustment', { source: 'admin_manual_adjustment', reason: 'Initial stock', setTotal: 7 }],
    ['an imported purchase', { source: 'siteone_catalog_add', reason: 'Initial stock' }],
    ['a row with no source', { reason: 'Initial stock' }],
  ])('%s that reads "Initial stock" still keeps the product', async (_what, metadata) => {
    const product = await addProduct();
    await addMovement(product, { movement_type: 'correction', stock_before: 0, stock_after: 7, metadata });
    expect((await remove(product)).statusCode).toBe(409);
    expect(await countOf('product_inventory_movements', product.id)).toBe(1);
  });

  test.each([
    ['service_product_usage', { service_type: 'Synthetic Service', usage_amount: 1, usage_unit: 'oz' }, 'product usage lines'],
    ['product_restock_requests', {}, 'restock requests'],
  ])('a product with a row in %s is kept', async (table, fields, label) => {
    const product = await addProduct();
    await trx(table).insert({ product_id: product.id, ...fields });
    const res = await remove(product);
    expect(res.statusCode).toBe(409);
    expect(res.body.error).toContain(`has ${label}.`);
    expect(await exists(product)).toBe(true);
  });

  test.each([[0, 0], [7, 7], [14.25, 14.25]])('a counted total of %p leaves exactly that on hand', async (setTotal, expected) => {
    const product = await addProduct();
    const res = await call('post', '/:productId/adjust', { params: { productId: product.id }, body: { movementType: 'correction', setTotal, unit: 'oz', reason: 'Count' } });
    expect(res.statusCode).toBe(200);
    const after = await trx('products_catalog').where({ id: product.id }).first('inventory_on_hand');
    expect(Number(after.inventory_on_hand)).toBe(expected);
    const movement = await trx('product_inventory_movements').where({ product_id: product.id }).first();
    expect([Number(movement.stock_before), Number(movement.stock_after)]).toEqual([10, expected]);
  });
});
