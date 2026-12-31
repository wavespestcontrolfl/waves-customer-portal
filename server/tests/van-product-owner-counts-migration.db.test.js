// The owner's six van counts on real PostgreSQL, one rolled-back transaction per test. Stock values are synthetic.
// CI runs a DB suite only when it carries this exact line (tests.yml greps for it).
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
jest.mock('../models/db', () => jest.fn(() => { throw new Error('Migrations must use the supplied transaction'); }));
const migration = require('../models/migrations/20261227232000_van_product_owner_counts');

const EXPECTED = {
  'Cyper TC': 8, 'Onslaught Fastcap': 14, 'Kontos Insecticide/Miticide': 7.45, 'Taurus SC': 19.5, 'LESCO Crosscheck Plus': 64, 'MGK Crossfire Bed Bug Concentrate': 3.25,
};

postgres('van product owner counts (live Postgres)', () => {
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
    await trx('products_catalog').whereIn(trx.raw('LOWER(name)'), Object.keys(EXPECTED).map((name) => name.toLowerCase()))
      .update({ name: trx.raw("'was ' || id::text") });
  });
  afterEach(async () => { jest.restoreAllMocks(); await trx.rollback(); });

  const add = async (name, amount, unit) => (await trx('products_catalog').insert({
    name, active: true, category: 'insecticide', inventory_on_hand: amount, inventory_unit: unit,
  }).returning('*'))[0];
  const onHand = async (row) => {
    const { inventory_on_hand: amount, inventory_unit: unit } = await trx('products_catalog').where({ id: row.id }).first();
    return [Number(amount), unit];
  };

  test('sets all six amounts and records each as his count', async () => {
    const rows = [];
    for (const name of Object.keys(EXPECTED)) rows.push(await add(name, 100, 'fl_oz'));
    await migration.up(trx);
    for (const row of rows) {
      expect(await onHand(row)).toEqual([EXPECTED[row.name], 'fl_oz']);
      const [entry] = await trx('product_inventory_movements').where({ product_id: row.id });
      expect([entry.movement_type, Number(entry.stock_before), Number(entry.stock_after), entry.metadata.source])
        .toEqual(['correction', 100, EXPECTED[row.name], 'owner_count_via_claude']);
    }
  });

  test.each([
    ['never counted', null, null, [19.5, 'fl_oz']],
    ['stocked in gallons', 1, 'gal', [0.1523, 'gal']],
    ['stocked by weight', 5, 'oz', [5, 'oz']],
  ])('Taurus %s', async (_label, amount, unit, expected) => {
    const row = await add('Taurus SC', amount, unit);
    await migration.up(trx);
    expect(await onHand(row)).toEqual(expected);
  });

  test('stock used after he counted is left alone', async () => {
    const row = await add('Taurus SC', 60, 'fl_oz');
    await trx('product_inventory_movements').insert({ product_id: row.id, movement_type: 'usage', quantity: -1.6, unit: 'fl_oz', created_at: new Date('2026-12-28T12:00:00Z') });
    await migration.up(trx);
    expect(await onHand(row)).toEqual([60, 'fl_oz']);
  });
});
