// Stonewall 4L and Heritage Action are archived (owner 2026-12-30; migration 20261230170000), through PostgreSQL. Always rolled back.
const { randomUUID } = require('crypto');
const { PRODUCTS, MIGRATION, up } = require('../models/migrations/20261230170000_archive_stonewall_4l_heritage_action');

const SKIP = !process.env.DATABASE_URL;

(SKIP ? describe.skip : describe)('archive Stonewall 4L and Heritage Action', () => {
  // Ids of their own, so a database that already holds the two real products can run this too.
  PRODUCTS.forEach((product) => { product.id = randomUUID(); });
  const [stonewall, heritage] = PRODUCTS;
  let db;
  let trx;
  const row = (id) => trx('products_catalog').where({ id }).first('archived_at', 'active', 'active_before_archive');
  const logged = () => trx('audit_log').where({ action: 'products_catalog.archived' }).whereIn('resource_id', PRODUCTS.map(({ id }) => id)).whereRaw("metadata->>'migration' = ?", [MIGRATION]).pluck('resource_id');

  beforeAll(() => { db = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL }); });
  afterAll(() => db.destroy());
  beforeEach(async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    trx = await db.transaction();
    // As in production: Stonewall in use, Heritage already off.
    await trx('products_catalog').whereIn('name', PRODUCTS.map(({ name }) => name)).update({ name: trx.raw("name || ' (set aside)'") });
    await trx('products_catalog').insert([{ ...stonewall, category: 'herbicide', active: true }, { ...heritage, category: 'fungicide', active: false, inventory_on_hand: 0 }]);
  });
  afterEach(async () => { await trx.rollback(); jest.restoreAllMocks(); });

  test('both are archived once, each with one line in the change log, and Restore would give back what was there', async () => {
    await up(trx);
    await up(trx);
    expect(await row(stonewall.id)).toEqual({ archived_at: expect.any(Date), active: false, active_before_archive: true });
    expect(await row(heritage.id)).toEqual({ archived_at: expect.any(Date), active: false, active_before_archive: false });
    expect((await logged()).sort()).toEqual([stonewall.id, heritage.id].sort());
  });

  test('an order cancelled after it may have gone out still holds the product', async () => {
    const [{ id }] = await trx('product_restock_requests').insert({ product_id: heritage.id, status: 'cancelled' }).returning('id');
    await trx('vendor_orders').insert({ restock_request_id: id, adapter: 'siteone', status: 'placed', placed_at: new Date() });
    await up(trx);
    expect((await row(heritage.id)).archived_at).toBeNull();
    expect(await logged()).toEqual([stonewall.id]);
  });

  test('stock on hand or a live order leaves that product alone', async () => {
    await trx('products_catalog').where({ id: stonewall.id }).update({ inventory_on_hand: 2 });
    await trx('product_restock_requests').insert({ product_id: heritage.id, status: 'open' });
    await up(trx);
    expect(await row(stonewall.id)).toEqual({ archived_at: null, active: true, active_before_archive: null });
    expect((await row(heritage.id)).archived_at).toBeNull();
    expect(await logged()).toEqual([]);
  });
});
