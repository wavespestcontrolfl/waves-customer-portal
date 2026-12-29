// One Moisture Manager row and the owner's counts on real PostgreSQL, one rolled-back transaction per test. Values are synthetic.
// CI runs a DB suite only when it carries this exact line (tests.yml greps for it).
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
jest.mock('../models/db', () => jest.fn(() => { throw new Error('Migrations must use the supplied transaction'); }));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
const migration = require('../models/migrations/20261229060000_moisture_manager_is_hydretain');

const NAMES = ['Hydretain Liquid', 'LESCO Moisture Manager', 'Southern Ag Copper Fungicide 27.15%', 'Blindside Herbicide'];

postgres('Moisture Manager is Hydretain (live Postgres)', () => {
  jest.setTimeout(90000);
  let database;
  let trx;
  let keep;
  let lesco;
  let copper;
  let blindside;

  beforeAll(() => {
    if (!['localhost', '127.0.0.1'].includes(new URL(process.env.DATABASE_URL).hostname)) throw new Error('Use a local or CI database');
    database = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } });
  });
  afterAll(async () => { await database?.destroy(); });
  const add = async (name, fields = {}) => (await trx('products_catalog')
    .insert({ name, active: true, category: 'synthetic', inventory_unit: 'fl_oz', ...fields }).returning('*'))[0];
  const read = (row) => trx('products_catalog').where({ id: row.id }).first();
  const stock = async (row) => { const { inventory_on_hand: value } = await read(row); return value == null ? null : Number(value); };
  const moves = (row) => trx('product_inventory_movements').where({ product_id: row.id });
  beforeEach(async () => {
    jest.spyOn(console, 'info').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    trx = await database.transaction();
    await trx('products_catalog').whereIn('name', NAMES).update({ name: trx.raw("'was ' || id::text"), display_name: null });
    keep = await add(NAMES[0]);
    lesco = await add(NAMES[1], { active: false, inventory_on_hand: 320 });
    copper = await add(NAMES[2], { active: false, inventory_on_hand: 16 });
    blindside = await add(NAMES[3], { inventory_on_hand: -0.0047, inventory_unit: 'lb' });
  });
  afterEach(async () => { jest.restoreAllMocks(); await trx.rollback(); });

  test('one row keeps the jug and both names, and a second run changes nothing', async () => {
    await migration.up(trx);
    expect(await read(keep)).toMatchObject({ active: true, merged_into_id: null, display_name: 'Moisture Manager (Hydretain)' });
    expect(await read(lesco)).toMatchObject({ active: false, merged_into_id: keep.id });
    expect([await stock(keep), await stock(lesco)]).toEqual([320, 0]);
    await migration.up(trx);
    expect(await moves(keep)).toHaveLength(1);
    expect(await moves(lesco)).toHaveLength(1);
  });

  test('the counts are his: copper 12 and still off, Blindside none', async () => {
    await migration.up(trx);
    expect([await stock(copper), await stock(blindside)]).toEqual([12, 0]);
    expect((await read(copper)).active).toBe(false);
    expect(Number((await moves(copper))[0].quantity)).toBe(-4);
    await migration.up(trx);
    expect(await moves(copper)).toHaveLength(1);
  });

  test('stock that moved after he counted is left alone', async () => {
    const used = { movement_type: 'usage', quantity: 2, unit: 'fl_oz', created_at: '2026-12-29T09:00:00Z' };
    await trx('product_inventory_movements').insert([copper, lesco].map((row) => ({ ...used, product_id: row.id })));
    await migration.up(trx);
    expect([await stock(copper), await stock(lesco), await stock(keep)]).toEqual([16, 320, null]);
    expect((await read(lesco)).merged_into_id).toBeNull();
  });

  test.each([
    ['the kept product already has stock: 5', () => trx('products_catalog').where({ id: keep.id }).update({ inventory_on_hand: 5 })],
    ['stock is not the 320 fl oz he confirmed', () => trx('products_catalog').where({ id: lesco.id }).update({ inventory_on_hand: 300 })],
    ['an open order', () => trx('product_restock_requests').insert({ product_id: lesco.id, status: 'open' })],
    ['a service that uses it', () => trx('service_product_usage').insert({ product_id: lesco.id, service_type: 'Synthetic', usage_amount: 1, usage_unit: 'oz' })],
  ])('nothing merges or moves: %s', async (reason, arrange) => {
    await arrange();
    const before = [await stock(keep), await stock(lesco)];
    await migration.up(trx);
    expect([await stock(keep), await stock(lesco)]).toEqual(before);
    expect(await read(lesco)).toMatchObject({ merged_into_id: null });
    expect((await trx('audit_log').where({ resource_id: String(lesco.id) }).first()).metadata.problems).toEqual([reason]);
  });

  test('a short name the office already gave stays', async () => {
    await trx('products_catalog').where({ id: keep.id }).update({ display_name: 'Hydretain' });
    await migration.up(trx);
    expect((await read(keep)).display_name).toBe('Hydretain');
  });
});
