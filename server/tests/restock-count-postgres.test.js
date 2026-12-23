// Changing how many containers an open restock request asks for, against PostgreSQL (CI's DB-gated pass; locally set
// DATABASE_URL to a migrated scratch database). Fixture tables are LIKE copies in a unique schema dropped after the suite.
const SKIP = !process.env.DATABASE_URL;
const knex = require('knex');
const { randomUUID } = require('crypto');

let mockConn;
jest.mock('../models/db', () => {
  const proxy = (...args) => mockConn(...args);
  proxy.raw = (...args) => mockConn.raw(...args);
  proxy.transaction = (...args) => mockConn.transaction(...args);
  proxy.schema = { hasTable: (...args) => mockConn.schema.hasTable(...args) };
  return proxy;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { changeRestockCount, updateRestockRequest } = require('../services/inventory-operations');

const TABLES = ['products_catalog', 'product_restock_requests', 'vendor_orders', 'distributor_product_map'];
const SIZE = 'pack:78:fl_oz';

jest.setTimeout(30000);
(SKIP ? describe.skip : describe)('restock count change on PostgreSQL', () => {
  const schema = `restock_count_${randomUUID().replaceAll('-', '')}`;
  let product;

  beforeAll(async () => {
    mockConn = knex({ client: 'pg', connection: process.env.DATABASE_URL, searchPath: [schema, 'public'], pool: { min: 0, max: 4 } });
    await mockConn.raw('CREATE SCHEMA ??', [schema]);
    for (const table of TABLES) await mockConn.raw('CREATE TABLE ??.?? (LIKE public.?? INCLUDING ALL)', [schema, table, table]);
  });
  beforeEach(async () => {
    [product] = await mockConn('products_catalog').insert({
      name: 'Synthetic SC', active: true, container_size: '78 fl oz', inventory_unit: 'fl_oz', inventory_on_hand: 4,
    }).returning('*');
  });
  afterEach(async () => {
    for (const table of TABLES) await mockConn.raw('TRUNCATE TABLE ??.??', [schema, table]);
  });
  afterAll(async () => {
    await mockConn.raw('DROP SCHEMA ?? CASCADE', [schema]);
    await mockConn.destroy();
  });

  const request = (overrides = {}) => mockConn('product_restock_requests').insert({
    product_id: product.id, status: 'open', requested_quantity: 78, unit: 'fl_oz', source: 'admin_order_screen', metadata: { kept: true }, ...overrides,
  }).returning('*').then(([row]) => row);
  const reload = (id) => mockConn('product_restock_requests').where({ id }).first();
  const change = (id, overrides = {}) => changeRestockCount(id, { count: 2, sizeKey: SIZE, expectedQuantity: 78, ...overrides }, { actorId: 'staff-1' });

  test('sets the amount to whole containers, keeps the request open and records who changed it', async () => {
    const req = await request();
    const { request: updated } = await change(req.id);
    expect(Number(updated.requested_quantity)).toBe(156);
    const saved = await reload(req.id);
    expect(saved).toMatchObject({ status: 'open', unit: 'fl_oz', closed_at: null });
    expect(saved.metadata).toMatchObject({ kept: true, lastManualAction: { action: 'change_count', actorId: 'staff-1', to: '156 fl_oz' } });
    expect(new Date(saved.updated_at).getTime()).toBeGreaterThan(new Date(req.updated_at).getTime());
  });

  test('two people pressing plus at once: one counts, the other is told', async () => {
    const req = await request();
    const results = await Promise.allSettled([change(req.id), change(req.id)]);
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(results.find((r) => r.status === 'rejected').reason).toMatchObject({ statusCode: 409, code: 'request_changed' });
    expect(Number((await reload(req.id)).requested_quantity)).toBe(156);
  });

  test.each(['ordered', 'received', 'cancelled'])('refuses a request already %s', async (status) => {
    const req = await request({ status });
    await expect(change(req.id)).rejects.toMatchObject({ statusCode: 409, code: 'request_not_open' });
    expect(Number((await reload(req.id)).requested_quantity)).toBe(78);
  });

  test('refuses what automatic ordering owns, by source or by its ledger row', async () => {
    for (const source of ['auto_reorder', 'auto_inventory']) {
      const auto = await request({ source, metadata: { containers: 1 } });
      await expect(change(auto.id)).rejects.toMatchObject({ statusCode: 409, code: 'auto_order_amount' });
      expect(Number((await reload(auto.id)).requested_quantity)).toBe(78);
    }
    const claimed = await request();
    await mockConn('vendor_orders').insert({ restock_request_id: claimed.id, adapter: 'siteone', status: 'needs_review' });
    await expect(change(claimed.id)).rejects.toMatchObject({ statusCode: 409, code: 'auto_order_amount' });
  });

  test('refuses a size that changed, less than one, a part and an unknown request', async () => {
    const req = await request();
    await expect(change(req.id, { sizeKey: 'pack:64:fl_oz' })).rejects.toMatchObject({ statusCode: 409, code: 'order_size_changed' });
    for (const count of [0, -1, 1.5]) await expect(change(req.id, { count })).rejects.toMatchObject({ statusCode: 400 });
    await expect(change(randomUUID())).rejects.toMatchObject({ statusCode: 404 });
    expect(Number((await reload(req.id)).requested_quantity)).toBe(78);
  });

  test('minus at one takes off only the request the screen showed', async () => {
    const takeOff = (id) => updateRestockRequest(id, { action: 'cancel', expectedQuantity: 78 }, { actorId: null });
    const raised = await request({ requested_quantity: 156 });
    await expect(takeOff(raised.id)).rejects.toMatchObject({ statusCode: 409, code: 'request_changed' });
    const bought = await request({ status: 'ordered' });
    await expect(takeOff(bought.id)).rejects.toMatchObject({ statusCode: 409, code: 'request_not_open' });
    expect([(await reload(raised.id)).status, (await reload(bought.id)).status]).toEqual(['open', 'ordered']);
    const same = await request();
    expect((await takeOff(same.id)).request.status).toBe('cancelled');
  });

  // The schedule's low-stock tile: minus and plus show only where the change above would be taken.
  test('the tile offers a count only on an open, single request in whole containers, and only to the office', async () => {
    const { orderStateFor } = require('../services/inventory-restock-queue');
    const tile = async (viewer = { isAdmin: true, actorId: null }) => (await orderStateFor([product.id], viewer)).get(product.id);
    const only = async (overrides) => { await mockConn('product_restock_requests').del(); return request(overrides); };
    expect(await tile()).toEqual({ orderSize: expect.objectContaining({ key: SIZE }), onList: null, request: null, photoUrl: null });
    const open = await only({ requested_quantity: 156 });
    expect(await tile()).toMatchObject({ onList: 'On the list', request: { id: open.id, quantity: 156, count: 2 } });
    expect(await tile({ isAdmin: false, actorId: randomUUID() })).toMatchObject({ onList: 'On the list', request: null });
    await only({ requested_quantity: 100 });
    expect((await tile()).request).toBeNull();
    for (const source of ['auto_reorder', 'auto_inventory']) {
      await only({ source });
      expect((await tile()).request).toBeNull();
    }
    await only({ status: 'ordered' });
    expect(await tile()).toMatchObject({ onList: 'Bought', request: null });
  });
});
