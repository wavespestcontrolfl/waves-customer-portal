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
    await layer.route.stack.at(-1).handle({ params: {}, query: {}, body: {}, techRole: 'admin', technicianId: null, ...req }, res, next);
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

  test('Missing Documents lists exactly the products whose row says one is missing, and a saved link takes it off', async () => {
    const url = 'https://maker.example/label.pdf';
    const names = ['meal', 'blank', 'full', 'sign', 'retired'];
    const facts = [{}, { label_url: ' ', sds_url: url }, { label_url: url, sds_url: url }, { category: 'supplies' }, { active: false }];
    const added = [];
    for (const [i, fields] of facts.entries()) added.push(await addProduct({ name: `Zqsynthetic ${names[i]}`, ...fields }));
    const list = async (stock) => (await call('get', '/', { query: { search: 'Zqsynthetic', stock } })).body.products;
    const said = Object.fromEntries((await list()).map((p) => [p.name.split(' ')[1], p.missingDocuments]));
    expect(said).toEqual({ meal: ['No label', 'No safety sheet'], blank: ['No label'], full: [], sign: [], retired: [] });
    expect((await list('missing_documents')).map((p) => p.name)).toEqual(['Zqsynthetic blank', 'Zqsynthetic meal']);

    const count = async () => (await call('get', '/stats')).body.products.missingDocuments;
    const before = await count();
    const save = router.stack.filter((l) => l.route?.path === '/:id' && l.route.methods.put).pop().route.stack[0].handle;
    const res = { status: () => res, json: jest.fn() };
    await save({ params: { id: added[1].id }, query: {}, body: { labelUrl: url }, techRole: 'admin' }, res, (err) => { throw err; });
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
    expect((await list('missing_documents')).map((p) => p.name)).toEqual(['Zqsynthetic meal']);
    expect(await count()).toBe(before - 1);
  });

  test('a search finds a product by the short name, the maker and the seller its row shows', async () => {
    const base = { category: 'supplies', active: true, tech_selectable: true };
    await trx('products_catalog').insert([
      { ...base, name: 'Zqmaker spray', epa_reg_number: '101563-999999' },
      { ...base, name: 'Zqseller spray', epa_reg_number: '5481-999999-101563' },
      { ...base, name: 'Zqother spray', epa_reg_number: '100-999999' },
      { ...base, name: 'Zqsaved spray', manufacturer: 'Envu' },
    ]);
    const names = async (search) => (await call('get', '/', { query: { search }, techRole: 'technician' })).body.products.map((p) => p.name);
    expect(await names('envu zq')).toEqual(['Zqmaker spray', 'Zqsaved spray', 'Zqseller spray']);
    const polo = 'Waves uniform polo shirt, long sleeve, Red, L, with logo (Port Authority K540LS)';
    if (!await trx('products_catalog').where({ name: polo }).first('id')) await trx('products_catalog').insert({ ...base, name: polo });
    expect(await names('long-sleeve polo, red, L')).toContain(polo);
  });

  describe('archive and restore', () => {
    const post = async (action, product) => {
      const layer = router.stack.find((l) => l.route?.path === `/:id/${action}`);
      const res = { statusCode: 200, status: (code) => { res.statusCode = code; return res; }, json: (body) => { res.body = body; return res; } };
      await layer.route.stack.at(-1).handle({ params: { id: product.id }, techRole: 'admin', technicianId: null }, res, (err) => { throw err; });
      return res;
    };
    const listed = async (query = {}, techRole = 'admin') => (
      (await call('get', '/', { techRole, query: { search: 'Zqarchive', ...query } })).body.products.map((p) => p.name)
    );
    const row = (product) => trx('products_catalog').where({ id: product.id }).first();
    const empty = { name: 'Zqarchive Herbicide', inventory_on_hand: 0, tech_selectable: true };

    test('a product that cannot be deleted leaves the list and its counts with its history, and comes back', async () => {
      const product = await addProduct(empty);
      await addMovement(product);
      const counts = async () => { const { total, archived } = (await call('get', '/stats')).body.products; return [total, archived]; };
      const [total, archived] = await counts();

      expect((await post('archive', product)).body).toEqual({ success: true });
      expect(await listed()).toEqual([]);
      expect(await listed({}, 'technician')).toEqual([]);
      expect(await listed({ stock: 'archived' }, 'technician')).toEqual([]);
      expect(await listed({ stock: 'archived' })).toEqual([product.name]);
      expect((await call('get', '/', { query: { search: 'Zqarchive', stock: 'archived' } })).body.products[0].archivedAt).toEqual(expect.any(Date));
      expect(await counts()).toEqual([total - 1, archived + 1]);
      expect((await row(product)).active).toBe(false);
      expect(await countOf('product_inventory_movements', product.id)).toBe(1);

      expect((await post('restore', product)).body).toEqual({ success: true });
      expect(await listed()).toEqual([product.name]);
      expect(await counts()).toEqual([total, archived]);
      expect(await row(product)).toMatchObject({ active: true, archived_at: null, active_before_archive: null });
      expect(await trx('audit_log').where({ resource_id: product.id }).orderBy('action').pluck('action'))
        .toEqual(['products_catalog.archived', 'products_catalog.restored']);
    });

    test('a product retired before it was archived, even twice, is still retired when it comes back', async () => {
      const product = await addProduct({ ...empty, active: false });
      await post('archive', product);
      await post('archive', product);
      await post('restore', product);
      expect(await row(product)).toMatchObject({ active: false, archived_at: null });
    });

    test.each([
      ['stock on hand', { inventory_on_hand: 2 }, null],
      ['an open order', {}, ['product_restock_requests', { status: 'ordered' }]],
      ['a service that uses it', {}, ['service_product_usage', { service_type: 'Synthetic Service', usage_amount: 1, usage_unit: 'oz' }]],
    ])('a product with %s is not archived', async (reason, fields, record) => {
      const product = await addProduct({ ...empty, ...fields });
      if (record) await trx(record[0]).insert({ product_id: product.id, ...record[1] });
      const res = await post('archive', product);
      expect(res.statusCode).toBe(409);
      expect(res.body.error).toBe(`Zqarchive Herbicide still has ${reason}, so it was not archived.`);
      expect(await row(product)).toMatchObject({ active: true, archived_at: null });
    });

    test.each([
      ['received, with a second shipment still due', 'received', { landedAfterReceive: '2026-01-02T12:00:00Z' }, 409],
      ['cancelled, with the vendor order still out', 'cancelled', {}, 409],
      ['received in full', 'received', {}, 200],
      ['cancelled, with the vendor order cancelled too', 'cancelled', { revokedAt: '2026-01-02T12:00:00Z' }, 200],
    ])('a request %s: archive follows the Restock list', async (_name, status, evidence, expected) => {
      const product = await addProduct(empty);
      const [request] = await trx('product_restock_requests').insert({ product_id: product.id, status }).returning('id');
      await trx('vendor_orders').insert({ restock_request_id: request.id, adapter: 'synthetic', status: 'placed', placed_at: new Date('2026-01-02T12:00:00Z'), evidence: JSON.stringify(evidence) });
      const res = await post('archive', product);
      expect(res.statusCode).toBe(expected);
      if (expected === 409) expect(res.body.error).toBe('Zqarchive Herbicide still has an open order, so it was not archived.');
    });

    test('a name taken since is not doubled by a restore', async () => {
      const product = await addProduct(empty);
      await post('archive', product);
      await addProduct({ ...empty, name: 'zqarchive herbicide ' });
      const res = await post('restore', product);
      expect(res.statusCode).toBe(409);
      expect(res.body.error).toBe('Another product is now named Zqarchive Herbicide, so it was not restored.');
      expect((await row(product)).archived_at).not.toBeNull();
    });

    test('an unknown product is a 404', async () => {
      expect((await post('archive', { id: '00000000-0000-4000-8000-000000000000' })).statusCode).toBe(404);
    });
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

  describe('manual vendor price edits', () => {
    const original = process.env.GATE_INVENTORY_MANUAL_PRICE_COSTS;
    const originalShipping = process.env.PRICE_SCAN_DEFAULT_SHIPPING_USD;
    beforeEach(() => {
      process.env.GATE_INVENTORY_MANUAL_PRICE_COSTS = 'true';
      process.env.PRICE_SCAN_DEFAULT_SHIPPING_USD = '15';
    });
    afterEach(() => {
      if (originalShipping === undefined) delete process.env.PRICE_SCAN_DEFAULT_SHIPPING_USD;
      else process.env.PRICE_SCAN_DEFAULT_SHIPPING_USD = originalShipping;
      if (original === undefined) delete process.env.GATE_INVENTORY_MANUAL_PRICE_COSTS;
      else process.env.GATE_INVENTORY_MANUAL_PRICE_COSTS = original;
    });

    const saved = { price: 90, quantity: '32 oz', shipping_cost: 10, tax_rate: 0.05, landed_cost: 105, vendor_sku: 'A' };

    const addOffer = (product, vendor, fields) => addPrice(product, vendor, { approval_status: 'approved', ...fields });

    async function reprice(product, vendorId, fields = {}) {
      const res = await call('put', '/:productId/pricing', {
        params: { productId: product.id },
        body: { vendorId, price: 100, quantity: '', sourceType: 'manual', ...fields },
      });
      expect(res.statusCode).toBe(200);
      return trx('vendor_pricing').where({ product_id: product.id, vendor_id: vendorId }).first();
    }

    const branch = { branch_id: 'S1', branch_name: 'Downtown', branch_location: 'Sarasota' };
    const stock = {
      availability: 'Limited', availability_status: 'limited', available_quantity: '2.0000',
      last_checked_at: new Date('2026-01-02T12:00:00Z'),
    };

    test('price-only edits keep branch and stock age without recording a fresh stock check', async () => {
      const product = await addProduct();
      const price = await addOffer(product, {}, { ...saved, ...branch, ...stock });
      const first = await reprice(product, price.vendor_id);
      const second = await reprice(product, price.vendor_id, { price: 105, branchLocation: 'Sarasota' });
      for (const row of [first, second]) {
        expect(row).toMatchObject({ ...branch, ...stock });
        const snapshot = await trx('price_snapshots').where({ id: row.latest_snapshot_id }).first();
        expect(snapshot).toMatchObject({
          ...branch, price_amount: row.price_amount, availability: null, availability_status: 'unknown', available_quantity: null,
        });
        expect(snapshot.captured_at.getTime()).toBeGreaterThan(stock.last_checked_at.getTime());
      }
      const result = await call('get', '/', { query: { search: product.name } });
      const listed = result.body.products.find((item) => item.id === product.id);
      expect(listed.vendorPricing).toContainEqual(expect.objectContaining({
        vendorId: price.vendor_id, price: 105, branchLocation: 'Sarasota', availability: 'Limited', lastChecked: stock.last_checked_at,
      }));
    });

    test.each([
      { availability_status: 'backorder' }, { available_quantity: '0.0000' }, { availability: 'Ask at counter' },
    ])('price-only edits keep undated stock evidence undated (%j)', async (evidence) => {
      const product = await addProduct();
      const price = await addOffer(product, {}, { ...saved, ...evidence, last_checked_at: null });
      expect(await reprice(product, price.vendor_id)).toMatchObject({ ...evidence, last_checked_at: null });
    });

    test.each([['In stock', 'in_stock'], [null, 'unknown'], ['', 'unknown']])(
      'explicit stock %p replaces the observation and clears its old quantity', async (availability, status) => {
        const product = await addProduct();
        const price = await addOffer(product, {}, { ...saved, ...branch, ...stock });
        const row = await reprice(product, price.vendor_id, { availability });
        const details = { ...branch, availability: availability || null, availability_status: status, available_quantity: null };
        expect(row).toMatchObject(details);
        expect(row.last_checked_at.getTime()).toBeGreaterThan(stock.last_checked_at.getTime());
        expect(await trx('price_snapshots').where({ id: row.latest_snapshot_id }).first()).toMatchObject(details);
      },
    );

    test.each([
      [{ branchLocation: 'Venice' }, 'Venice'], [{ branchLocation: null }, null], [{ branchLocation: '' }, null],
      [{ vendorSku: 'B' }, null], [{ url: 'https://example.com/replacement' }, null],
    ])('changing the location or listing cannot import branch stock (%j)', async (fields, location) => {
      const product = await addProduct();
      const price = await addOffer(product, {}, { ...saved, ...branch, ...stock });
      const row = await reprice(product, price.vendor_id, fields);
      expect(row).toMatchObject({
        branch_id: null, branch_name: location, branch_location: location,
        availability: null, availability_status: 'unknown', available_quantity: null,
      });
    });

    test('a new branch can report its own stock without taking the old branch ID or count', async () => {
      const product = await addProduct();
      const price = await addOffer(product, {}, { ...saved, ...branch, ...stock });
      const row = await reprice(product, price.vendor_id, { branchLocation: 'Venice', availability: 'Backorder' });
      const details = {
        branch_id: null, branch_name: 'Venice', branch_location: 'Venice', available_quantity: null,
        availability: 'Backorder', availability_status: 'backorder',
      };
      expect(row).toMatchObject(details);
      expect(await trx('price_snapshots').where({ id: row.latest_snapshot_id }).first()).toMatchObject(details);
    });

    test.each([{ is_active: false }, { approval_status: 'pending' }, { expires_at: new Date('2020-01-01') }])(
      'ineligible listings do not supply branch or stock (%j)', async (fields) => {
        const product = await addProduct();
        const price = await addOffer(product, {}, { ...saved, ...branch, ...stock, ...fields });
        expect(await reprice(product, price.vendor_id)).toMatchObject({
          branch_id: null, branch_name: null, branch_location: null, availability: null,
          availability_status: 'unknown', available_quantity: null,
        });
      },
    );

    test.each([
      [{ price: 13 }, '10.00', '0.0650', '24.50'],
      [{ price: 10.075, shippingCost: 0, taxRate: 0 }, '0.00', '0.0000', '10.08'],
      [{ price: 1000, shippingCost: '0.005', taxRate: 0.06666 }, '0.01', '0.0667', '1066.71'],
    ])('decimal pack totals match the saved inputs and buy list after a second save (%j)', async (fields, ship, tax, total) => {
      const { toPlanProduct } = require('../services/procurement/weekly-buy-list');
      const product = await addProduct({ unit_size_oz: 32, inventory_unit: 'fl_oz' });
      const price = await addOffer(product, {}, { ...saved, quantity: '32 fl oz', tax_rate: 0.065 });
      const first = await reprice(product, price.vendor_id, fields);
      const second = await reprice(product, price.vendor_id, { price: fields.price });
      for (const row of [first, second]) {
        expect(row).toMatchObject({
          shipping_cost: ship, tax_rate: tax, landed_cost: total, shipping_estimate: Number(ship).toFixed(4),
        });
        const plan = toPlanProduct({ row: product, pricing: [row], now: new Date('2026-12-20T12:00:00Z') });
        expect(plan).toMatchObject({ packCents: Math.round(Number(total) * 100), plusShipping: false });
      }
    });

    test.each([
      ['32 oz', { unit_size_oz: 32 }, 'rankPerOz', 32],
      ['10 stations', { container_size: '1 station' }, 'rankPerUnit', 10],
      ['box', {}, 'statedPackTotal', 1],
    ])('decimal pack totals agree in the vendor ranking for %s', (quantity, product, field, units) => {
      const row = { source_type: 'manual', quantity, price: 13, shipping_cost: '10.00', tax_rate: '0.0650' };
      const score = (offer = row) => router.scoreVendorRows([offer], product).ranked[0][field] * units;
      expect(score({ ...row, source_type: 'manual_seed' })).toBeCloseTo(24.49, 6);
      expect(score()).toBeCloseTo(24.50, 6);
      delete process.env.GATE_INVENTORY_MANUAL_PRICE_COSTS;
      expect(score()).toBeCloseTo(24.49, 6);
    });

    test.each([{ shipping_cost: -10 }, { tax_rate: -0.05 }])('an invalid saved amount cannot reduce a new offer (%j)', async (charges) => {
      const product = await addProduct({ unit_size_oz: 32 });
      const price = await addOffer(product, {}, { ...saved, ...charges });
      const res = await call('put', '/:productId/pricing', {
        params: { productId: product.id }, body: { vendorId: price.vendor_id, price: 100 },
      });
      expect(res.statusCode).toBe(400);
      expect(await trx('vendor_pricing').where({ id: price.id }).first()).toEqual(price);
      expect(await countOf('price_history', product.id)).toBe(0);
      const fixed = await reprice(product, price.vendor_id, { shippingCost: 10, taxRate: 0.05 });
      expect(fixed.landed_cost).toBe('115.50');
    });

    test.each([
      ['32 oz', { unit_size_oz: 32 }],
      ['10 stations', { unit_size_oz: null, container_size: '10 stations' }],
    ])('a half-cent manual pack saves the same catalog total for %s', async (quantity, pack) => {
      const product = await addProduct(pack);
      const price = await addOffer(product, { name: 'Synthetic SiteOne Supply' }, { price: 12, quantity });
      const row = await reprice(product, price.vendor_id, { price: 10.075, taxRate: 0 });
      const catalog = () => trx('products_catalog').where({ id: product.id }).first();
      expect(row.landed_cost).toBe('10.08');
      expect(Number((await catalog()).best_price)).toBe(10.08);
      delete process.env.GATE_INVENTORY_MANUAL_PRICE_COSTS;
      await reprice(product, price.vendor_id, { price: 10.075, quantity, taxRate: 0 });
      expect(Number((await catalog()).best_price)).toBe(10.07);
    });

    test.each([
      { approval_status: 'pending' }, { approval_status: 'rejected' },
      { is_active: false }, { expires_at: '2020-01-01T00:00:00Z' },
    ])('an ineligible offer cannot supply charges or a pack (%j)', async (state) => {
      const product = await addProduct({ unit_size_oz: 32 });
      const price = await addOffer(product, {}, { ...saved, ...state, rebate_estimate: 4, hazmat_fee_estimate: 2 });
      const row = await reprice(product, price.vendor_id);
      expect(row).toMatchObject({
        shipping_cost: null, tax_rate: null, quantity: '', landed_cost: '100.00', hazmat_fee_estimate: null, rebate_estimate: null,
      });
    });

    test.each([
      ['32 oz', { unit_size_oz: 128 }, '128 oz'],
      ['10 stations', { unit_size_oz: null, container_size: '40 stations' }, '40 stations'],
    ])('four packs use the cent-rounded price in the catalog and comparison for %s', async (quantity, pack, full) => {
      const product = await addProduct(pack);
      const price = await addOffer(product, { name: 'Synthetic SiteOne Supply' }, { price: 12, quantity, approval_status: 'auto_approved' });
      const catalog = () => trx('products_catalog').where({ id: product.id }).first();
      const row = await reprice(product, price.vendor_id, { price: 10.075, taxRate: 0 });
      expect(row.quantity).toBe(quantity);
      const solo = await catalog();
      const cheaper = await addOffer(product, { name: 'Other Synthetic Supply' }, { price: 40.31, quantity: full, shipping_cost: 0 });
      await reprice(product, price.vendor_id, { price: 10.075 });
      expect({ total: Number(solo.best_price), winner: (await catalog()).best_vendor_pricing_id }).toEqual({
        total: 40.32, winner: cheaper.id,
      });
    });

    test('an expired offer keeps its ordering identifiers without inheriting old costs', async () => {
      const product = await addProduct();
      const url = 'https://example.com/item';
      const price = await addOffer(product, {}, { ...saved, vendor_product_url: url, expires_at: '2020-01-01T00:00:00Z' });
      const row = await reprice(product, price.vendor_id);
      expect(row).toMatchObject({ vendor_sku: 'A', vendor_product_url: url, shipping_cost: null, tax_rate: null, quantity: '' });
    });

    test('job costs use the same four rounded packs as the count catalog', async () => {
      const { costLineFromUsage } = require('../services/product-costing');
      const product = await addProduct({ unit_size_oz: null, container_size: '40 stations' });
      const price = await addOffer(product, { name: 'Synthetic SiteOne Supply' }, { price: 12, quantity: '10 stations' });
      await reprice(product, price.vendor_id, { price: 10.075, taxRate: 0 });
      const catalog = await trx('products_catalog').where({ id: product.id }).first();
      const job = costLineFromUsage({ ...catalog, usage_amount: 40, usage_unit: 'each' });
      expect(Number(catalog.best_price)).toBe(40.32);
      expect(job.source).toBe('cost_per_unit');
      expect(job.cost).toBeCloseTo(40.32, 6);
    });

    test.each([{}, { shippingCost: 0 }])('a sub-cent price stays positive when scaled to 1000 units (%j)', async (fields) => {
      const product = await addProduct({ unit_size_oz: 1000, inventory_unit: 'fl_oz', inventory_on_hand: 0 });
      const price = await addOffer(product, { name: 'Synthetic SiteOne Supply' }, { price: 12, quantity: '1 fl oz' });
      const row = await reprice(product, price.vendor_id, { price: 0.004, ...fields });
      const catalog = () => trx('products_catalog').where({ id: product.id }).first();
      const solo = await catalog();
      const cheaper = await addOffer(product, { name: 'Other Synthetic Supply' }, { price: 3.5, quantity: '1000 fl oz', shipping_cost: 0 });
      await reprice(product, price.vendor_id, { price: 0.004 });
      const { planGroups, toPlanProduct } = require('../services/procurement/weekly-buy-list');
      const planned = toPlanProduct({
        row: product, pricing: [{ ...row, vendor_name: 'Synthetic SiteOne Supply' }], now: new Date('2026-12-20T12:00:00Z'),
      });
      const group = {
        demand: new Map([[product.id, { qty: 1000, unit: 'fl_oz', reasons: new Set(['lawn_plan']) }]]),
        firstAt: '2026-12-07', lawnNoPlan: 0, unplanned: 0, unitProblems: new Set(), mixMissing: new Set(), extra: new Set(), lawnMismatch: new Set(),
      };
      const lists = planGroups({ groups: new Map([['a', group]]), products: new Map([[product.id, planned]]), techs: new Map() });
      expect({ cost: Number(solo.best_price), winner: (await catalog()).best_vendor_pricing_id, cents: lists.get('a').estTotalCents })
        .toEqual({ cost: 4, winner: cheaper.id, cents: 400 });
    });

    test.each([['off', 'manual'], ['on', 'price_report']])('an unresolved hazmat fee keeps the weekly line unpriced (%s, %s)', (setting, source) => {
      const { toPlanProduct } = require('../services/procurement/weekly-buy-list');
      process.env.GATE_INVENTORY_MANUAL_PRICE_COSTS = setting;
      const planned = toPlanProduct({
        row: { id: 'p1', name: 'Synthetic liquid', inventory_unit: 'fl_oz', inventory_on_hand: '0' },
        now: new Date('2026-12-20T12:00:00Z'),
        pricing: [{ product_id: 'p1', vendor_id: 'v', quantity: '1 gal', is_best_price: true, price: '90', price_amount: '90',
          source_type: source, landed_cost: '90.00', hazmat_fee_estimate: '5' }],
      });
      expect(planned.packCents).toBeNull();
    });

    test('a price-only save uses the saved shipping and tax rate on the new price throughout', async () => {
      const product = await addProduct({ unit_size_oz: 32 });
      const price = await addOffer(product, {}, saved);
      const row = await reprice(product, price.vendor_id);
      expect(row).toMatchObject({
        quantity: '32 oz', shipping_cost: '10.00', shipping_estimate: '10.0000', tax_rate: '0.0500',
        landed_cost: '115.50', price_per_oz: '3.1250', normalized_unit_price: '3.1250', landed_unit_price: '3.6094',
      });
      const snapshot = await trx('price_snapshots').where({ id: row.latest_snapshot_id }).first();
      expect(snapshot).toMatchObject({
        vendor_pricing_id: row.id, quantity: '32 oz', shipping_estimate: '10.00',
        landed_unit_price: '3.6094', normalized_unit_price: '3.1250',
      });
      const catalog = await trx('products_catalog').where({ id: product.id }).first();
      expect(Number(catalog.best_price)).toBe(115.5);
      expect(Number(catalog.best_price_amount_cached)).toBe(100);
      const history = await trx('price_history').where({ product_id: product.id }).first();
      expect(Number(history.price)).toBe(90);
    });

    test('the next edit uses the last saved inputs and points to its own snapshot', async () => {
      const product = await addProduct({ unit_size_oz: 32 });
      const price = await addOffer(product, {}, saved);
      const first = await reprice(product, price.vendor_id, { shippingCost: 6, taxRate: 0 });
      const last = await reprice(product, price.vendor_id, { price: 120 });
      expect(last).toMatchObject({ shipping_cost: '6.00', tax_rate: '0.0000', landed_cost: '126.00' });
      expect(last.latest_snapshot_id).not.toBe(first.latest_snapshot_id);
      const snapshot = await trx('price_snapshots').where({ id: last.latest_snapshot_id }).first();
      expect(snapshot).toMatchObject({ shipping_estimate: '6.00', landed_unit_price: '3.9375' });
      expect(Number(snapshot.price)).toBe(120);
    });

    test('the cheaper delivered offer wins even when the edited sticker price is lower', async () => {
      const product = await addProduct({ unit_size_oz: 32 });
      // Without a stated charge this synthetic listing gets a free-shipping
      // rule, so losing the saved costs would incorrectly make it the winner.
      const a = await addOffer(product, { name: 'Synthetic SiteOne Supply' }, saved);
      const b = await addOffer(product, { name: 'Other Synthetic Supply' }, {
        price: 112, quantity: '32 oz', shipping_cost: 0, approval_status: 'approved',
      });
      const row = await reprice(product, a.vendor_id, { quantity: '32 oz' });
      expect(row.is_best_price).toBe(false);
      const catalog = await trx('products_catalog').where({ id: product.id }).first();
      expect(catalog.best_vendor_pricing_id).toBe(b.id);
      expect(Number(catalog.best_price)).toBe(112);
    });

    test.each([
      [{ shippingCost: 0 }, '0.00', '0.0500', '105.00'],
      [{ taxRate: 0 }, '10.00', '0.0000', '110.00'],
      [{ shippingCost: null }, null, '0.0500', '105.00'],
      [{ taxRate: '' }, '10.00', null, '110.00'],
      [{ shippingCost: 5, taxRate: 0.1 }, '5.00', '0.1000', '115.50'],
    ])('explicit fields take precedence independently (%j)', async (fields, shipping, tax, total) => {
      const product = await addProduct();
      const price = await addOffer(product, {}, saved);
      const row = await reprice(product, price.vendor_id, fields);
      expect(row).toMatchObject({ shipping_cost: shipping, tax_rate: tax, landed_cost: total });
    });

    test('clearing a pack explicitly removes its unit prices and keeps stated charges', async () => {
      const product = await addProduct({ unit_size_oz: 32 });
      const price = await addOffer(product, {}, saved);
      const blank = await reprice(product, price.vendor_id);
      expect(blank.quantity).toBe('32 oz');
      const row = await reprice(product, price.vendor_id, { quantity: null });
      expect(row).toMatchObject({
        quantity: null, price_per_oz: null, normalized_unit_price: null, landed_unit_price: null,
        shipping_cost: '10.00', tax_rate: '0.0500', landed_cost: '115.50',
      });
      const snapshot = await trx('price_snapshots').where({ id: row.latest_snapshot_id }).first();
      expect(snapshot).toMatchObject({ quantity: null, normalized_unit_price: null, landed_unit_price: null });
    });

    test('a stated free shipment stays free and an estimate alone never becomes a stated cost', async () => {
      const product = await addProduct({ unit_size_oz: 32 });
      const free = await addOffer(product, {}, { shipping_cost: 0, quantity: '32 oz' });
      const estimated = await addOffer(product, { name: 'Other Synthetic Supply' }, { shipping_estimate: 20, landed_cost: 32.5 });
      const freeRow = await reprice(product, free.vendor_id);
      expect(freeRow).toMatchObject({ shipping_cost: '0.00', tax_rate: null, landed_cost: '100.00' });
      const other = await reprice(product, estimated.vendor_id);
      expect(other).toMatchObject({ shipping_cost: null, tax_rate: null, landed_cost: '100.00' });
    });

    test('a new vendor does not inherit delivery costs from the current best offer', async () => {
      const product = await addProduct({ unit_size_oz: 32 });
      await addOffer(product, {}, { ...saved, is_best_price: true });
      const [vendor] = await trx('vendors').insert({ name: 'New Synthetic Supply' }).returning('*');
      const row = await reprice(product, vendor.id, { quantity: '32 oz' });
      expect(row).toMatchObject({ shipping_cost: null, tax_rate: null, landed_cost: '100.00' });
    });

    test('a placeholder without a saved price has no charges to carry forward', async () => {
      const product = await addProduct();
      const placeholder = await addOffer(product, {}, { ...saved, price: null, price_amount: null });
      const row = await reprice(product, placeholder.vendor_id);
      expect(row).toMatchObject({ shipping_cost: null, tax_rate: null, landed_cost: '100.00', quantity: '' });
      expect(await trx('price_history').where({ product_id: product.id })).toHaveLength(0);
    });

    test.each([
      ['a changed vendor item', {}, { vendorSku: 'B' }],
      ['an unpriced placeholder', { price: null, price_amount: null }, {}],
      ['a changed listing without an item number', { vendor_sku: null, vendor_product_url: 'https://example.com/old' }, { url: 'https://example.com/new' }],
    ])('%s cannot supply a missing pack or delivery charges', async (_label, before, fields) => {
      const product = await addProduct({ unit_size_oz: 32 });
      const price = await addOffer(product, {}, { ...saved, ...before });
      const res = await call('put', '/:productId/pricing', {
        params: { productId: product.id },
        body: { vendorId: price.vendor_id, price: 100, ...fields },
      });
      expect(res.statusCode).toBe(200);
      const row = await trx('vendor_pricing').where({ id: price.id }).first();
      expect(row).toMatchObject({
        quantity: null, price_per_oz: null, landed_unit_price: null, shipping_cost: null, tax_rate: null,
      });
      const snapshot = await trx('price_snapshots').where({ id: row.latest_snapshot_id }).first();
      expect(snapshot).toMatchObject({ quantity: null, normalized_unit_price: null, landed_unit_price: null });
      if (fields.vendorSku) expect(row.vendor_sku).toBe(fields.vendorSku);
      const next = await reprice(product, price.vendor_id);
      expect(next).toMatchObject({ quantity: null, price_per_oz: null });
    });

    test.each([{ vendorSku: 'B' }, { url: 'https://example.com/new' }])('a replacement drops old rebates and fees before ranking (%j)', async (change) => {
      const product = await addProduct({ unit_size_oz: 32 });
      const price = await addOffer(product, {}, {
        ...saved, vendor_product_url: 'https://example.com/old', rebate_estimate: 8, hazmat_fee_estimate: 4,
      });
      const cheaper = await addOffer(product, { name: 'Other Synthetic Supply' }, {
        price: 110, quantity: '32 oz', shipping_cost: 0, approval_status: 'approved',
      });
      const row = await reprice(product, price.vendor_id, { ...change, quantity: '32 oz' });
      expect(row).toMatchObject({ rebate_estimate: null, hazmat_fee_estimate: null, is_best_price: false });
      const catalog = await trx('products_catalog').where({ id: product.id }).first();
      expect(catalog.best_vendor_pricing_id).toBe(cheaper.id);
    });

    test.each([
      [1, 100.001, '100.0010', '100.00'],
      [32, 100.001, '100.0010', '100.00'],
      [128, 100.00499, '100.0050', '100.01'],
      [128, '100.00495', '100.0050', '100.01'],
      [32, 100.00476, '100.0048', '100.00', {}],
    ])('fractional cents never make a %i oz pack ship free at %s', async (size, input, stored, landed, tax = { taxRate: 0 }) => {
      const product = await addProduct({ unit_size_oz: size });
      const quantity = String(size) + ' oz';
      const price = await addOffer(product, {}, { price: 90, quantity });
      const cheaper = await addOffer(product, { name: 'Other Synthetic Supply' }, {
        price: 110, quantity, shipping_cost: 0, approval_status: 'approved',
      });
      const row = await reprice(product, price.vendor_id, { price: input, ...tax });
      expect(row).toMatchObject({ price_amount: stored, landed_cost: landed, is_best_price: false });
      const catalog = await trx('products_catalog').where({ id: product.id }).first();
      expect(catalog.best_vendor_pricing_id).toBe(cheaper.id);
    });

    test.each([[true], [[1]], ['0x10']])('a malformed manual price cannot replace a real price (%j)', async (price) => {
      const product = await addProduct();
      const previous = await addOffer(product, {}, saved);
      const res = await call('put', '/:productId/pricing', {
        params: { productId: product.id }, body: { vendorId: previous.vendor_id, price },
      });
      expect(res.statusCode).toBe(400);
      expect(await trx('vendor_pricing').where({ id: previous.id }).first()).toMatchObject({
        price: '90.00', shipping_cost: '10.00', tax_rate: '0.0500',
      });
    });

    test('a replacement item clears the old link before a later save by link', async () => {
      const product = await addProduct({ unit_size_oz: 32 });
      const url = 'https://example.com/old';
      const price = await addOffer(product, {}, { ...saved, vendor_product_url: url });
      const second = await reprice(product, price.vendor_id, { vendorSku: 'B', quantity: '16 oz', shippingCost: 5 });
      expect(second).toMatchObject({ vendor_sku: 'B', vendor_product_url: null, shipping_cost: '5.00', quantity: '16 oz' });
      const first = await reprice(product, price.vendor_id, { url });
      expect(first).toMatchObject({ vendor_sku: null, vendor_product_url: url, shipping_cost: null, tax_rate: null, quantity: '' });
    });

    test('a replacement link clears the old item number before a later save by item number', async () => {
      const product = await addProduct({ unit_size_oz: 32 });
      const price = await addOffer(product, {}, { ...saved, vendor_product_url: 'https://example.com/old' });
      const url = 'https://example.com/new';
      const second = await reprice(product, price.vendor_id, { url, quantity: '16 oz', shippingCost: 5 });
      expect(second).toMatchObject({ vendor_sku: null, vendor_product_url: url, shipping_cost: '5.00', quantity: '16 oz' });
      const first = await reprice(product, price.vendor_id, { vendorSku: 'A' });
      expect(first).toMatchObject({ vendor_sku: 'A', vendor_product_url: null, shipping_cost: null, tax_rate: null, quantity: '' });
    });

    test('the weekly buy list rounds the pack with estimated shipping once at a half cent', async () => {
      const { toPlanProduct } = require('../services/procurement/weekly-buy-list');
      const product = await addProduct({ unit_size_oz: 32, inventory_unit: 'fl_oz' });
      const price = await addOffer(product, {}, { price: 90, quantity: '32 fl oz' });
      const offer = await reprice(product, price.vendor_id, { price: 100.115, taxRate: 0 });
      const plan = toPlanProduct({
        row: product, pricing: [{ ...offer, vendor_name: 'Synthetic Audit Supply' }], now: new Date('2026-12-20T12:00:00Z'),
      });
      expect(plan).toMatchObject({ packCents: 11512, plusShipping: false });
    });

    test('the weekly buy list includes estimated shipping for a manual zero-tax price only with the switch on', async () => {
      const { toPlanProduct } = require('../services/procurement/weekly-buy-list');
      const product = await addProduct({ unit_size_oz: 32, inventory_unit: 'fl_oz' });
      const price = await addOffer(product, {}, { price: 90, quantity: '32 fl oz' });
      const offer = await reprice(product, price.vendor_id, { taxRate: 0 });
      const plan = () => toPlanProduct({
        row: product, pricing: [{ ...offer, vendor_name: 'Synthetic Audit Supply' }], now: new Date('2026-12-20T12:00:00Z'),
      });
      expect(plan()).toMatchObject({ packCents: 11500, plusShipping: false });
      delete process.env.GATE_INVENTORY_MANUAL_PRICE_COSTS;
      expect(plan()).toMatchObject({ packCents: 10000, plusShipping: false });
    });

    test.each([{}, { vendorSku: 'FIRST' }])('the same link keeps its pack and delivery charges (%j)', async (fields) => {
      const product = await addProduct({ unit_size_oz: 32 });
      const url = 'https://example.com/item';
      const price = await addOffer(product, {}, { ...saved, vendor_sku: null, vendor_product_url: url });
      const row = await reprice(product, price.vendor_id, { url, ...fields });
      expect(row).toMatchObject({
        vendor_sku: fields.vendorSku ?? null, quantity: '32 oz', shipping_cost: '10.00', tax_rate: '0.0500', landed_cost: '115.50',
      });
    });

    test('saving zero tax without shipping still uses estimated shipping on both saves', async () => {
      const product = await addProduct({ unit_size_oz: 32 });
      await addOffer(product, {}, { price: 110, quantity: '32 oz', shipping_cost: 0, approval_status: 'approved' });
      const [vendor] = await trx('vendors').insert({ name: 'Other Synthetic Supply' }).returning('*');
      const fields = { quantity: '32 oz', taxRate: 0 };
      const first = await reprice(product, vendor.id, fields);
      const again = await reprice(product, vendor.id, fields);
      // $100 plus the $15 vendor estimate loses to $110 delivered.
      expect(first.is_best_price).toBe(false);
      expect(again.is_best_price).toBe(false);
      for (const offer of [first, again]) {
        expect(offer).toMatchObject({ tax_rate: '0.0000', shipping_cost: null, landed_cost: '100.00' });
      }
    });

    test('switch off keeps the current vendor for zero tax and unknown shipping', () => {
      delete process.env.GATE_INVENTORY_MANUAL_PRICE_COSTS;
      const offers = [
        { id: 'manual', vendor_name: 'Synthetic Supply', source_type: 'manual', price: 100, quantity: '32 oz', tax_rate: '0.0000' },
        { id: 'delivered', price: 110, quantity: '32 oz', shipping_cost: 0 },
      ];
      const best = router.scoreVendorRows(offers, { unit_size_oz: 32 }).pool[0];
      expect(best.row.id).toBe('manual');
      expect(best.shipping).toBeNull();
    });

    test.each([
      { source_type: 'hermes_price_report' },
      { shipping_cost: '0.00' },
      { tax_rate: '0.0500' },
      { landed_cost: '112.00' },
      { landed_unit_price: '3.5000', normalized_unit_price: '3.1250' },
    ])('the zero-tax exception leaves other quotes alone (%j)', (extra) => {
      const offer = {
        vendor_name: 'Synthetic Supply', source_type: 'manual', price: 100, quantity: '32 oz', tax_rate: '0.0000', ...extra,
      };
      expect(router.scoreVendorRows([offer], { unit_size_oz: 32 }).pool[0].shipping).toBeNull();
    });

    test('a supplied pack size replaces the old one and the totals use the stated costs only once', async () => {
      const product = await addProduct({ unit_size_oz: 32 });
      const price = await addOffer(product, {}, saved);
      const row = await reprice(product, price.vendor_id, { quantity: '2 x 32 oz', vendorSku: ' A ' });
      expect(row).toMatchObject({ quantity: '2 x 32 oz', landed_cost: '115.50', landed_unit_price: '1.8047' });
    });

    test.each([
      ['off', {}],
      ['different vendor item', { vendorSku: 'B' }],
      ['nonmanual', { sourceType: 'manual_seed' }],
    ])('%s does not carry the old costs forward', async (which, fields) => {
      if (which === 'off') delete process.env.GATE_INVENTORY_MANUAL_PRICE_COSTS;
      const product = await addProduct();
      const price = await addOffer(product, {}, saved);
      const row = await reprice(product, price.vendor_id, fields);
      expect(row).toMatchObject({ shipping_cost: null, tax_rate: null, landed_cost: '100.00', quantity: '' });
    });
  });
});
