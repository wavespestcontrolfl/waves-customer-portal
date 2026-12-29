// The product size merge on real PostgreSQL, one rolled-back transaction per test. Catalog names are real; values are synthetic.
// CI runs a DB suite only when it carries this exact line (tests.yml greps for it).
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
jest.mock('../models/db', () => jest.fn(() => { throw new Error('Migrations must use the supplied transaction'); }));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
const migration = require('../models/migrations/20261229030000_merge_product_sizes');

const KEEP = 'Dominion 2L 27.5 oz';
const SIZE = 'Dominion 2L 1 gal';
const NAMES = [KEEP, SIZE, 'Arborjet NUTRIROOT 1 gal', 'Arborjet NUTRIROOT 1 qt', 'Arborjet NUTRIROOT 2.5 gal',
  'Roundup QuikPRO Dry', 'Roundup QuikPRO Dry Dose Pak (15 x 1.5 oz)'];

postgres('merge product sizes (live Postgres)', () => {
  jest.setTimeout(90000);
  let database;
  let trx;
  let keep;
  let size;

  beforeAll(() => {
    if (!['localhost', '127.0.0.1'].includes(new URL(process.env.DATABASE_URL).hostname)) throw new Error('Use a local or CI database');
    database = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } });
  });
  afterAll(async () => { await database?.destroy(); });
  const add = async (name, fields = {}) => (await trx('products_catalog').insert({ name, active: true, category: 'synthetic', ...fields }).returning('*'))[0];
  const read = (row) => trx('products_catalog').where({ id: row.id }).first();
  const problemsOf = async (row) => (await trx('audit_log').where({ resource_id: String(row.id) }).first()).metadata.problems;
  beforeEach(async () => {
    jest.spyOn(console, 'info').mockImplementation(() => {});
    trx = await database.transaction();
    await trx('products_catalog').whereIn('name', NAMES).update({ name: trx.raw("'was ' || id::text") });
    const fields = { epa_reg_number: '53883-229', active_ingredient: 'Imidacloprid 21.4%' };
    keep = await add(KEEP, fields);
    size = await add(SIZE, fields);
  });
  afterEach(async () => { jest.restoreAllMocks(); await trx.rollback(); });

  test('the other size is switched off and points at the kept one; a second run changes nothing', async () => {
    await migration.up(trx);
    expect(await read(size)).toMatchObject({ merged_into_id: keep.id, active: false });
    expect(await read(keep)).toMatchObject({ merged_into_id: null, active: true });
    await migration.up(trx);
    expect(await trx('audit_log').where({ resource_id: String(size.id) })).toHaveLength(1);
  });

  test('both NUTRIROOT sizes, which carry no EPA number, merge into the gallon', async () => {
    const gallon = await add(NAMES[2], { active_ingredient: '2-2-3' });
    const others = [await add(NAMES[3], { active_ingredient: '2-2-3' }), await add(NAMES[4], { active_ingredient: '2-2-3' })];
    await migration.up(trx);
    for (const row of others) expect(await read(row)).toMatchObject({ merged_into_id: gallon.id, active: false });
  });

  test.each([
    ['stock on it: 3 fl_oz', () => trx('products_catalog').where({ id: size.id }).update({ inventory_on_hand: 3, inventory_unit: 'fl_oz' })],
    ['an open order', () => trx('product_restock_requests').insert({ product_id: size.id, status: 'open' })],
    ['a service that uses it', () => trx('service_product_usage').insert({ product_id: size.id, service_type: 'Synthetic', usage_amount: 1, usage_unit: 'oz' })],
    ['the kept product is inactive', () => trx('products_catalog').where({ id: keep.id }).update({ active: false })],
    ['the two sizes name different ingredients', () => trx('products_catalog').where({ id: size.id }).update({ active_ingredient: 'Other' })],
    ['a vendor price the kept product does not have', async () => {
      const [vendor] = await trx('vendors').insert({ name: 'Synthetic Supply', active: true }).returning('*');
      await trx('vendor_pricing').insert({ product_id: size.id, vendor_id: vendor.id, price: 9, price_amount: 9, approval_status: 'approved' });
    }],
  ])('a size stays on and unmerged: %s', async (reason, arrange) => {
    await arrange();
    await migration.up(trx);
    expect(await read(size)).toMatchObject({ merged_into_id: null, active: true });
    expect(await problemsOf(size)).toEqual([reason]);
  });
});
