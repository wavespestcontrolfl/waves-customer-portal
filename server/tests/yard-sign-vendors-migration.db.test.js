// Migration 20270101090000 on real Postgres. Each test runs inside a transaction that is always rolled back.
const SKIP = !process.env.DATABASE_URL;

(SKIP ? describe.skip : describe)('yard sign vendors (real PG)', () => {
  const migration = require('../models/migrations/20270101090000_yard_sign_vendors');
  const NAMES = ['A.G.E. Graphics', 'Great Lakes Marking Products', 'RND Signs'];
  const CODES = [33, 34, 35];
  let db;
  let trx;
  beforeAll(() => { db = require('../models/db'); });
  afterAll(async () => { if (db) await db.destroy(); });
  beforeEach(async () => {
    trx = await db.transaction();
    // The migrated database already has the three: put them out of the way.
    await trx('vendors').whereIn('name', NAMES).orWhereIn('code', CODES).update({ code: null, name: trx.raw("'Renamed ' || id") });
  });
  afterEach(async () => { await trx.rollback(); });

  const added = () => trx('vendors').whereIn('name', NAMES).orderBy('name').select('name', 'code', 'website', 'active', 'price_scraping_enabled');

  test('adds the three once, with no price scan, and down leaves them', async () => {
    await migration.up(trx);
    await migration.up(trx);
    await migration.down(trx);
    expect(await added()).toEqual([
      { name: 'A.G.E. Graphics', code: 34, website: 'https://www.agegraphics.com', active: true, price_scraping_enabled: false },
      { name: 'Great Lakes Marking Products', code: 33, website: 'https://www.greatlakesmarkingproducts.com', active: true, price_scraping_enabled: false },
      { name: 'RND Signs', code: 35, website: 'https://www.rndsigns.com', active: true, price_scraping_enabled: false },
    ]);
  });

  test('a vendor already there, in other letter case, keeps its values', async () => {
    await trx('vendors').insert({ name: 'RND SIGNS', website: 'https://example.com', active: false });
    await migration.up(trx);
    const rows = await trx('vendors').whereRaw("LOWER(name) = 'rnd signs'").select('name', 'code', 'website', 'active');
    expect(rows).toEqual([{ name: 'RND SIGNS', code: null, website: 'https://example.com', active: false }]);
  });

  test('a code held by another vendor does not stop the deploy', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    await trx('vendors').insert({ name: 'Added by hand', code: 33 });
    await migration.up(trx);
    expect((await added()).map((row) => row.code)).toEqual([34, null, 35]);
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });
});
