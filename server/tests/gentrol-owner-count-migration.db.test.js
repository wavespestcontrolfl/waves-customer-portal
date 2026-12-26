// The owner's Gentrol count on real PostgreSQL, one rolled-back transaction per test. Stock values are synthetic.
// CI runs a DB suite only when it carries this exact line (tests.yml greps for it).
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
jest.mock('../models/db', () => jest.fn(() => { throw new Error('Migrations must use the supplied transaction'); }));
const migration = require('../models/migrations/20261226160000_gentrol_owner_count');

postgres('Gentrol owner count (live Postgres)', () => {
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
    trx = await database.transaction();
    await trx('products_catalog').where({ name: 'Gentrol Complete EC3' }).update({ name: trx.raw("'was ' || id::text") });
  });
  afterEach(async () => { jest.restoreAllMocks(); await trx.rollback(); });

  const add = async (onHand, unit) => (await trx('products_catalog').insert({
    name: 'Gentrol Complete EC3', active: true, category: 'insecticide', inventory_on_hand: onHand, inventory_unit: unit,
  }).returning('*'))[0];
  const onHand = async (row) => {
    const { inventory_on_hand: amount, inventory_unit: unit } = await trx('products_catalog').where({ id: row.id }).first();
    return [Number(amount), unit];
  };

  test.each([
    ['never counted', null, null, [10.67, 'fl_oz']],
    ['shown as a full bottle', 16, 'fl_oz', [10.67, 'fl_oz']],
    ['shown as empty', 0, 'fl_oz', [10.67, 'fl_oz']],
    ['already right', 10.67, 'fl_oz', [10.67, 'fl_oz']],
    ['stocked in gallons', 0.125, 'gal', [0.0833, 'gal']],
    ['more than one bottle', 32, 'fl_oz', [32, 'fl_oz']],
    ['stocked by the piece', 1, 'each', [1, 'each']],
  ])('%s', async (_label, amount, unit, expected) => {
    const row = await add(amount, unit);
    await migration.up(trx);
    expect(await onHand(row)).toEqual(expected);
  });

  test('stock that moved after he counted is left alone', async () => {
    const row = await add(5, 'fl_oz');
    await trx('product_inventory_movements').insert({
      product_id: row.id, movement_type: 'correction', quantity: 1, unit: 'fl_oz', created_at: new Date('2026-12-26T10:00:00Z'),
    });
    await migration.up(trx);
    expect(await onHand(row)).toEqual([5, 'fl_oz']);
  });
});
