// Certainty restored after a mistaken zero, on real PostgreSQL, one rolled-back transaction per test. Stock values are synthetic.
// CI runs a DB suite only when it carries this exact line (tests.yml greps for it).
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
jest.mock('../models/db', () => jest.fn(() => { throw new Error('Migrations must use the supplied transaction'); }));
const migration = require('../models/migrations/20261228102000_certainty_count_restored');

postgres('Certainty count restored (live Postgres)', () => {
  jest.setTimeout(90000);
  let database;
  let trx;
  beforeAll(() => {
    if (!['localhost', '127.0.0.1'].includes(new URL(process.env.DATABASE_URL).hostname)) throw new Error('Use a local or CI database');
    database = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } });
  });
  afterAll(async () => { await database?.destroy(); });
  beforeEach(async () => {
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    trx = await database.transaction();
    await trx('products_catalog').whereRaw("name ~* '^(certainty|heritage g)'")
      .update({ name: trx.raw("'was ' || id::text") });
  });
  afterEach(async () => { jest.restoreAllMocks(); await trx.rollback(); });

  const add = async (name, amount, unit) => (await trx('products_catalog').insert({
    name, active: true, category: 'fertilizer', inventory_on_hand: amount, inventory_unit: unit,
  }).returning('*'))[0];
  const onHand = async (row) => {
    const { inventory_on_hand: amount, inventory_unit: unit } = await trx('products_catalog').where({ id: row.id }).first();
    return [Number(amount), unit];
  };

  const zeroIt = require('../models/migrations/20261228101000_certainty_heritage_g_out');

  test('Certainty gets back the amount it had, once, and Heritage G stays at zero', async () => {
    const certainty = await add('Certainty Turf Herbicide', 2.08, 'oz');
    const heritage = await add('Heritage G', 30, 'lb');
    await zeroIt.up(trx);
    expect(await onHand(certainty)).toEqual([0, 'oz']);
    await trx('product_inventory_movements').where({ product_id: certainty.id }).update({ created_at: new Date('2026-12-28T07:00:00Z') });
    await migration.up(trx);
    await migration.up(trx);
    expect(await onHand(certainty)).toEqual([2.08, 'oz']);
    expect(await onHand(heritage)).toEqual([0, 'lb']);
    expect(await trx('product_inventory_movements').where({ product_id: certainty.id })).toHaveLength(2);
  });

  test('stock the office entered after the zero is left alone', async () => {
    const row = await add('Certainty Turf Herbicide', 2.08, 'oz');
    await zeroIt.up(trx);
    await trx('product_inventory_movements').insert({ product_id: row.id, movement_type: 'receive', quantity: 1.25, unit: 'oz', created_at: new Date(Date.now() + 60000) });
    await trx('products_catalog').where({ id: row.id }).update({ inventory_on_hand: 1.25 });
    await migration.up(trx);
    expect(await onHand(row)).toEqual([1.25, 'oz']);
  });

  test('a count that was never zeroed is left alone', async () => {
    const row = await add('Certainty Turf Herbicide', 2.08, 'oz');
    await migration.up(trx);
    expect(await onHand(row)).toEqual([2.08, 'oz']);
  });
});
