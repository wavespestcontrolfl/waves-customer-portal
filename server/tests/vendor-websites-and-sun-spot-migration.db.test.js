// Migration 20261222040000 on real Postgres. Runs inside a transaction that is always rolled back.
const SKIP = !process.env.DATABASE_URL;

(SKIP ? describe.skip : describe)('vendor websites and Sun Spot Supply migration (real PG)', () => {
  const migration = require('../models/migrations/20261222040000_vendor_websites_and_sun_spot');
  const SEEDED = { 'BWI Companies': 'https://www.bfrg.com', 'Golf Course Lawn Store': 'https://www.golfcourselawnstore.com', Geoponics: 'https://www.geoponics.com' };
  let db;
  beforeAll(() => { db = require('../models/db'); });
  afterAll(async () => { if (db) await db.destroy(); });

  const rolledBack = async (work) => {
    const rollback = new Error('rollback');
    await expect(db.transaction(async (trx) => { await seed(trx); await work(trx); throw rollback; })).rejects.toBe(rollback);
  };
  const seed = async (trx) => {
    await trx('vendors').whereIn('name', [...Object.keys(SEEDED), 'Sun Spot Supply']).del();
    await trx('vendors').insert(Object.entries(SEEDED).map(([name, website]) => ({ name, website, type: 'online' })));
    await trx('vendors').insert({ name: 'Sun Spot Supply', website: '', type: 'regional', active: true });
  };
  const websites = async (trx) => Object.fromEntries((await trx('vendors').whereIn('name', Object.keys(SEEDED)).select('name', 'website')).map((v) => [v.name, v.website]));
  const sunSpot = (trx) => trx('vendors').where({ name: 'Sun Spot Supply' }).first();

  test('writes the three current websites and removes a Sun Spot Supply nothing uses', () => rolledBack(async (trx) => {
    await migration.up(trx);
    expect(await websites(trx)).toEqual({
      'BWI Companies': 'https://www.bwicompanies.com', 'Golf Course Lawn Store': 'https://golfcourselawn.store', Geoponics: 'https://geoponicscorp.com',
    });
    expect(await sunSpot(trx)).toBeUndefined();
  }));

  test('a website the office changed stays', () => rolledBack(async (trx) => {
    await trx('vendors').where({ name: 'BWI Companies' }).update({ website: 'https://office.example' });
    await migration.up(trx);
    expect((await websites(trx))['BWI Companies']).toBe('https://office.example');
  }));

  test('a Sun Spot Supply with a price is turned off and keeps the price', () => rolledBack(async (trx) => {
    const vendor = await sunSpot(trx);
    const [product] = await trx('products_catalog').insert({ name: 'Synthetic Sun Spot product', category: 'insecticide' }).returning('id');
    await trx('vendor_pricing').insert({ vendor_id: vendor.id, product_id: product.id, price: 10 });
    await migration.up(trx);
    expect(await sunSpot(trx)).toMatchObject({ id: vendor.id, active: false });
    expect(await trx('vendor_pricing').where({ vendor_id: vendor.id })).toHaveLength(1);
  }));
});
