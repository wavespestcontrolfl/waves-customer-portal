// The owner's Certainty count on real PostgreSQL, one rolled-back transaction per test. Stock values are synthetic.
// CI runs a DB suite only when it carries this exact line (tests.yml greps for it).
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
jest.mock('../models/db', () => jest.fn(() => { throw new Error('Migrations must use the supplied transaction'); }));
const migration = require('../models/migrations/20261227230000_certainty_owner_count');

const NAME = 'Certainty Turf Herbicide';

postgres('Certainty owner count (live Postgres)', () => {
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
    await trx('products_catalog').where({ name: NAME }).update({ name: trx.raw("'was ' || id::text") });
  });
  afterEach(async () => { jest.restoreAllMocks(); await trx.rollback(); });

  const add = async (onHand, unit) => (await trx('products_catalog').insert({
    name: NAME, active: true, category: 'herbicide', inventory_on_hand: onHand, inventory_unit: unit,
  }).returning('*'))[0];
  const onHand = async (row) => {
    const { inventory_on_hand: amount, inventory_unit: unit } = await trx('products_catalog').where({ id: row.id }).first();
    return [Number(amount), unit];
  };
  const move = (row, type) => trx('product_inventory_movements').insert({
    product_id: row.id, movement_type: type, quantity: 0.1, unit: 'oz', created_at: new Date('2026-12-27T23:30:00Z'),
  });

  test.each([
    ['the December 24 count', 0.83, 'oz', [2.08, 'oz']],
    ['stocked in grams', 23.53, 'g', [59.06, 'g']],
    ['never counted', null, null, [2.08, 'oz']],
    ['stocked by the piece', 1, 'each', [1, 'each']],
  ])('%s', async (_label, amount, unit, expected) => {
    const row = await add(amount, unit);
    await migration.up(trx);
    expect(await onHand(row)).toEqual(expected);
  });

  test('the ledger shows it as his count, up from what was there', async () => {
    const row = await add(0.83, 'oz');
    await migration.up(trx);
    const [entry] = await trx('product_inventory_movements').where({ product_id: row.id });
    expect([entry.movement_type, Number(entry.quantity), Number(entry.stock_before), Number(entry.stock_after)]).toEqual(['correction', 1.25, 0.83, 2.08]);
    expect(entry.metadata.source).toBe('owner_count_via_claude');
  });

  test('stock used after he counted is left alone, a truck count is not a use', async () => {
    const row = await add(0.83, 'oz');
    await move(row, 'truck_count');
    await migration.up(trx);
    expect(await onHand(row)).toEqual([2.08, 'oz']);
    await trx('products_catalog').where({ id: row.id }).update({ inventory_on_hand: 1.98 });
    await move(row, 'usage');
    await migration.up(trx);
    expect(await onHand(row)).toEqual([1.98, 'oz']);
  });
});
