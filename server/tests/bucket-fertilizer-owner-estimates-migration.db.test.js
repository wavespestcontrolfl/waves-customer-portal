// The four bucket estimates on real PostgreSQL, one rolled-back transaction per test. Stock values are synthetic.
// CI runs a DB suite only when it carries this exact line (tests.yml greps for it).
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
jest.mock('../models/db', () => jest.fn(() => { throw new Error('Migrations must use the supplied transaction'); }));
const migration = require('../models/migrations/20261228100000_bucket_fertilizer_owner_estimates');

const EXPECTED = {
  'LESCO 10-0-22 50% PolyPlus OPTI45 50% YaraRega 2% Fe 2% Mg KMAG MOP SOP Turfgrass Granular Fertilizer': 75,
  'LESCO 8-2-12 100% Poly Plus OPTI Kieserite 4% Mg 9.26% S 0.15% B 0.05% Cu 0.15% Fe 2% Mn 0.15% Zn Palm & Tropical Ornamental Granular Fertilizer': 40,
  'LESCO Elite 0-0-28 AM 7.5% Fe 6.5% Mn 9% S Turfgrass Granular Fertilizer': 20,
  'LESCO Stonewall 0.43% 0-0-8 AM 2.72% S 2% Cl SOP Pre-Emergent Mini Granular Herbicide Plus Fertilizer': 20,
};
const STONEWALL = Object.keys(EXPECTED)[3];

postgres('bucket fertilizer estimates (live Postgres)', () => {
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
    await trx('products_catalog').whereRaw("name ILIKE 'LESCO%'")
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

  test('sets all four amounts and records each as an estimate, not a weight', async () => {
    const rows = [];
    for (const name of Object.keys(EXPECTED)) rows.push(await add(name, 100, 'lb'));
    await migration.up(trx);
    for (const row of rows) {
      expect(await onHand(row)).toEqual([EXPECTED[row.name], 'lb']);
      const [entry] = await trx('product_inventory_movements').where({ product_id: row.id });
      expect([entry.movement_type, Number(entry.stock_before), Number(entry.stock_after), entry.metadata.source, entry.metadata.reason.includes('not weighed')])
        .toEqual(['correction', 100, EXPECTED[row.name], 'owner_count_via_claude', true]);
    }
  });

  test.each([
    ['never counted', null, null, [20, 'lb']],
    ['stocked in ounces', 800, 'oz', [320, 'oz']],
    ['stocked by the bag', 1, 'bag', [1, 'bag']],
  ])('Stonewall 0-0-8 %s', async (_label, amount, unit, expected) => {
    const row = await add(STONEWALL, amount, unit);
    await migration.up(trx);
    expect(await onHand(row)).toEqual(expected);
  });

  test('a second run, or two products that match, changes nothing', async () => {
    const row = await add(STONEWALL, 60, 'lb');
    await migration.up(trx);
    await migration.up(trx);
    expect(await onHand(row)).toEqual([20, 'lb']);
    expect(await trx('product_inventory_movements').where({ product_id: row.id })).toHaveLength(1);
    const twins = [await add(`${Object.keys(EXPECTED)[2]} 50 lb`, 5, 'lb'), await add(Object.keys(EXPECTED)[2], 7, 'lb')];
    await migration.up(trx);
    expect([await onHand(twins[0]), await onHand(twins[1])]).toEqual([[5, 'lb'], [7, 'lb']]);
  });

  test('stock used after he filmed them is left alone', async () => {
    const row = await add(STONEWALL, 60, 'lb');
    await trx('product_inventory_movements').insert({ product_id: row.id, movement_type: 'usage', quantity: -1.6, unit: 'lb', created_at: new Date('2026-12-28T12:00:00Z') });
    await migration.up(trx);
    expect(await onHand(row)).toEqual([60, 'lb']);
  });
});
