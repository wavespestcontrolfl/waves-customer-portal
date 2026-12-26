// The owner's SpeedZone count on real PostgreSQL, one rolled-back transaction per test. Stock values are synthetic.
// CI runs a DB suite only when it carries this exact line (tests.yml greps for it).
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
jest.mock('../models/db', () => jest.fn(() => { throw new Error('Migrations must use the supplied transaction'); }));
const migration = require('../models/migrations/20261226080000_speedzone_owner_count');

postgres('SpeedZone owner count (live Postgres)', () => {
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
    await trx('products_catalog').where({ name: 'SpeedZone Southern' }).update({ name: trx.raw("'was ' || id::text") });
  });
  afterEach(async () => { jest.restoreAllMocks(); await trx.rollback(); });

  const add = async (onHand, unit) => (await trx('products_catalog').insert({
    name: 'SpeedZone Southern', active: true, category: 'herbicide', inventory_on_hand: onHand, inventory_unit: unit,
  }).returning('*'))[0];
  const onHand = async (row) => {
    const { inventory_on_hand: amount, inventory_unit: unit } = await trx('products_catalog').where({ id: row.id }).first();
    return [Number(amount), unit];
  };

  test.each([
    ['never counted', null, null, [320, 'fl_oz']],
    ['short in fluid ounces', 300, 'fl_oz', [320, 'fl_oz']],
    ['already right', 320, 'fl_oz', [320, 'fl_oz']],
    ['stocked in gallons', 1, 'gal', [2.5, 'gal']],
    ['more than one jug', 640, 'fl_oz', [640, 'fl_oz']],
    ['stocked by the piece', 1, 'each', [1, 'each']],
  ])('%s', async (_label, amount, unit, expected) => {
    const row = await add(amount, unit);
    await migration.up(trx);
    expect(await onHand(row)).toEqual(expected);
  });

  test('stock that moved after he counted is left alone', async () => {
    const row = await add(300, 'fl_oz');
    await trx('product_inventory_movements').insert({
      product_id: row.id, movement_type: 'correction', quantity: 1, unit: 'fl_oz', created_at: new Date('2026-12-26T05:00:00Z'),
    });
    await migration.up(trx);
    expect(await onHand(row)).toEqual([300, 'fl_oz']);
  });
});
