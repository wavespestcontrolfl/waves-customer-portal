// Certainty and Heritage G at zero on real PostgreSQL, one rolled-back transaction per test. Stock values are synthetic.
// CI runs a DB suite only when it carries this exact line (tests.yml greps for it).
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
jest.mock('../models/db', () => jest.fn(() => { throw new Error('Migrations must use the supplied transaction'); }));
const migration = require('../models/migrations/20261228101000_certainty_heritage_g_out');

postgres('Certainty and Heritage G used up (live Postgres)', () => {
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

  test.each([['Certainty Turf Herbicide', 2.08, 'oz'], ['Heritage G', 30, 'lb'], ['Heritage G', null, null]])('%s from %s %s goes to zero and stays listed', async (name, amount, unit) => {
    const row = await add(name, amount, unit);
    await migration.up(trx);
    expect(await onHand(row)).toEqual([0, unit || 'lb']);
    expect((await trx('products_catalog').where({ id: row.id }).first()).active).toBe(true);
    const [entry] = await trx('product_inventory_movements').where({ product_id: row.id });
    expect([entry.movement_type, Number(entry.quantity), Number(entry.stock_after)]).toEqual(['correction', amount ? -amount : 0, 0]);
  });

  test('a new bottle received after he said so is left alone', async () => {
    const row = await add('Certainty Turf Herbicide', 1.25, 'oz');
    await trx('product_inventory_movements').insert({ product_id: row.id, movement_type: 'receive', quantity: 1.25, unit: 'oz', created_at: new Date('2026-12-28T15:00:00Z') });
    await migration.up(trx);
    expect(await onHand(row)).toEqual([1.25, 'oz']);
  });
});
