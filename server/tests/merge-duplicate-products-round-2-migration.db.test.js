// The second duplicate merge on real PostgreSQL, one rolled-back transaction per test. Catalog names are real; values are synthetic.
// CI runs a DB suite only when it carries this exact line (tests.yml greps for it).
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
jest.mock('../models/db', () => jest.fn(() => { throw new Error('Migrations must use the supplied transaction'); }));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
const migration = require('../models/migrations/20261226030000_merge_duplicate_products_round_2');

const IRON = 'LESCO Chelated Iron Plus';
const IRON_DUPLICATES = [
  'LESCO 12-0-0 Chelated Iron Plus',
  'LESCO Chelated Iron Plus 12-0-0 2% Mn 6% Fe 4% S All Purpose Liquid Fertilizer',
  'LESCO Chelated Iron Plus 12-0-0 6%Fe 2%Mn',
  'LESCO Chelated Iron Plus 12-0-0 6% Fe 2% Mn All Purpose Liquid Fertilizer',
];
const STONEWALL = ['LESCO Stonewall 0-0-7', 'LESCO Stonewall 0.43% 0-0-7'];
const GEL = ['Advion Cockroach Gel Bait', 'Advion Cockroach Gel'];
const EVOLUTION = 'Advion Evolution Cockroach Gel Bait';

postgres('merge duplicate products, round 2 (live Postgres)', () => {
  jest.setTimeout(90000);
  let database;
  let trx;

  beforeAll(() => {
    if (!['localhost', '127.0.0.1'].includes(new URL(process.env.DATABASE_URL).hostname)) throw new Error('Use a local or CI database');
    database = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } });
  });
  afterAll(async () => { await database?.destroy(); });
  beforeEach(async () => {
    jest.spyOn(console, 'info').mockImplementation(() => {});
    trx = await database.transaction();
    await trx('products_catalog').whereIn('name', [IRON, ...IRON_DUPLICATES, ...STONEWALL, ...GEL, EVOLUTION])
      .update({ name: trx.raw("'was ' || id::text") });
  });
  afterEach(async () => { jest.restoreAllMocks(); await trx.rollback(); });

  const add = async (name, active, fields = {}) => (await trx('products_catalog').insert({ name, active, category: 'fertilizer', ...fields }).returning('*'))[0];
  const mergedInto = async (row) => (await trx('products_catalog').where({ id: row.id }).first()).merged_into_id;
  const problemsOf = async (row) => (await trx('audit_log').where({ resource_id: String(row.id) }).first()).metadata.problems;
  const priceFor = async (product, fields = {}) => {
    const vendor = await trx('vendors').where({ name: 'Synthetic Turf Supply' }).first()
      || (await trx('vendors').insert({ name: 'Synthetic Turf Supply', active: true }).returning('*'))[0];
    await trx('vendor_pricing').insert({ product_id: product.id, vendor_id: vendor.id, price: 35, quantity: '2.5 gal', approval_status: 'approved', ...fields });
  };

  test('the iron duplicates merge into one row, except the one that still holds stock', async () => {
    const keep = await add(IRON, true);
    const rows = [];
    for (const name of IRON_DUPLICATES) rows.push(await add(name, false));
    await trx('products_catalog').where({ id: rows[3].id }).update({ inventory_on_hand: 320, inventory_unit: 'fl_oz' });
    await migration.up(trx);
    const merged = [];
    for (const row of rows) merged.push(await mergedInto(row));
    expect(merged).toEqual([keep.id, keep.id, keep.id, null]);
    expect(await problemsOf(rows[3])).toEqual(['stock on the duplicate: 320 fl_oz']);
    await migration.up(trx);
    expect(await mergedInto(rows[0])).toBe(keep.id);
  });

  test('the two old roach gels merge while both are off, and Evolution is left alone', async () => {
    const fields = { epa_reg_number: '100-1484', active_ingredient: 'Indoxacarb 0.6%' };
    const keep = await add(GEL[0], false, fields);
    const duplicate = await add(GEL[1], false, fields);
    const evolution = await add(EVOLUTION, true, fields);
    await migration.up(trx);
    expect(await mergedInto(duplicate)).toBe(keep.id);
    expect(await mergedInto(evolution)).toBeNull();
    expect(await mergedInto(keep)).toBeNull();
  });

  test.each([
    ['another EPA number', {}, { epa_reg_number: '10404-117' }, 'the duplicate has EPA number 10404-117, not 10404-89'],
    ['a kept product switched off', { active: false }, {}, 'the kept product is inactive'],
    ['a duplicate still on', {}, { active: true }, 'the duplicate is still active'],
  ])('Stonewall stays apart with %s', async (_label, keepFields, duplicateFields, reason) => {
    const epa = { epa_reg_number: '10404-89' };
    await add(STONEWALL[0], true, { ...epa, ...keepFields });
    const duplicate = await add(STONEWALL[1], false, { ...epa, ...duplicateFields });
    await migration.up(trx);
    expect(await mergedInto(duplicate)).toBeNull();
    expect(await problemsOf(duplicate)).toEqual([reason]);
  });

  test.each([
    ['no price', null, false],
    ['an expired price', { expires_at: new Date('2026-01-01T12:00:00Z') }, false],
    ['a usable price', {}, true],
  ])('a duplicate with a usable price, when the kept product has %s from that vendor', async (_label, keptPrice, merges) => {
    const keep = await add(STONEWALL[0], true, { epa_reg_number: '10404-89' });
    const duplicate = await add(STONEWALL[1], false, { epa_reg_number: null, active_ingredient: 'Prodiamine 0.43%' });
    await priceFor(duplicate);
    if (keptPrice) await priceFor(keep, keptPrice);
    await migration.up(trx);
    expect(await mergedInto(duplicate)).toBe(merges ? keep.id : null);
    expect(await problemsOf(duplicate)).toEqual(merges ? [] : ['a vendor price the kept product does not have']);
  });

  test.each([
    ['an open order', 'product_restock_requests', { status: 'open' }],
    ['a service that uses it', 'service_product_usage', { service_type: 'Synthetic service', usage_amount: 1, usage_unit: 'oz' }],
  ])('%s on the duplicate holds the pair', async (reason, table, fields) => {
    await add(IRON, true);
    const duplicate = await add(IRON_DUPLICATES[0], false);
    await trx(table).insert({ product_id: duplicate.id, ...fields });
    await migration.up(trx);
    expect(await mergedInto(duplicate)).toBeNull();
    expect(await problemsOf(duplicate)).toEqual([reason]);
  });
});
