// Migration 20261229050000 on real Postgres. Runs inside a transaction that is always rolled back.
const SKIP = !process.env.DATABASE_URL;

(SKIP ? describe.skip : describe)('vendors back on, Tetrino price migration (real PG)', () => {
  const migration = require('../models/migrations/20261229050000_vendors_back_on_tetrino_price');
  const TETRINO = 'Tetrino Insecticide';
  const VENDORS = { SiteOne: 1, 'Intermountain Turf': 8, 'Seed World USA': 7, 'Walmart Business': 26, 'Sticker Mule': 25 };
  let db;
  beforeAll(() => { db = require('../models/db'); });
  afterAll(async () => { if (db) await db.destroy(); });

  const vendor = (trx, name) => trx('vendors').where({ name }).first();
  const product = (trx) => trx('products_catalog').where({ name: TETRINO }).first();
  const prices = async (trx) => trx('vendor_pricing').where({ product_id: (await product(trx)).id }).orderBy('price');
  const seed = async (trx) => {
    // Migrated databases already hold these: set them aside, never delete.
    await trx('products_catalog').where({ name: TETRINO }).update({ name: `${TETRINO} (set aside)` });
    await trx('vendors').whereIn('code', Object.values(VENDORS)).update({ name: trx.raw("name || ' (set aside)'"), code: null });
    await trx('vendors').insert(Object.entries(VENDORS).map(([name, code]) => ({
      name, code, type: 'online', active: name === 'SiteOne', price_scraping_enabled: false,
    })));
    await trx('products_catalog').insert({ name: TETRINO, category: 'test', container_size: '1 gal', unit_size_oz: 128, inventory_unit: 'fl_oz' });
    await trx('vendor_pricing').insert({
      product_id: (await product(trx)).id, vendor_id: (await vendor(trx, 'SiteOne')).id, price: 606.72, price_amount: 606.72,
      quantity: '1 gal', approval_status: 'approved', is_active: true, source_type: 'manual',
    });
  };
  const rolledBack = async (work) => {
    const rollback = new Error('rollback');
    await expect(db.transaction(async (trx) => { await seed(trx); await work(trx); throw rollback; })).rejects.toBe(rollback);
  };

  test('stores the scan can read come back with the price check; the rest come back without it; Sticker Mule stays off', () => rolledBack(async (trx) => {
    await migration.up(trx);
    for (const name of ['Intermountain Turf', 'Seed World USA']) {
      expect(await vendor(trx, name)).toMatchObject({ active: true, price_scraping_enabled: true });
    }
    expect(await vendor(trx, 'Walmart Business')).toMatchObject({ active: true, price_scraping_enabled: false });
    expect(await vendor(trx, 'Sticker Mule')).toMatchObject({ active: false });
    const event = await trx('audit_log').where({ action: 'migration:20261229050000:vendor_on', resource_id: String((await vendor(trx, 'Intermountain Turf')).id) }).first();
    expect(event.metadata.before).toEqual({ active: false, price_scraping_enabled: false });
  }));

  test('Intermountain becomes the best Tetrino price and SiteOne stays on file', () => rolledBack(async (trx) => {
    await migration.up(trx);
    const saved = await product(trx);
    expect(saved).toMatchObject({ best_vendor: 'Intermountain Turf', best_price_status: 'current', needs_pricing: false });
    expect(Number(saved.best_price)).toBeCloseTo(507.96, 2);
    expect((await prices(trx)).map((row) => [row.price, row.is_best_price])).toEqual([['507.96', true], ['606.72', false]]);
  }));

  test('a price the office already saved wins, and a second run changes nothing', () => rolledBack(async (trx) => {
    await trx('vendor_pricing').insert({
      product_id: (await product(trx)).id, vendor_id: (await vendor(trx, 'Intermountain Turf')).id, price: 499, quantity: '1 gal',
    });
    await migration.up(trx);
    const events = () => trx('audit_log').where('action', 'like', 'migration:20261229050000:%').count('* as n').first();
    const before = await events();
    await migration.up(trx);
    expect(await events()).toEqual(before);
    expect((await prices(trx)).map((row) => row.price)).toEqual(['499.00', '606.72']);
  }));
});
