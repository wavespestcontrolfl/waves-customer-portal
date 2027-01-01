// Migrations 20270101093000 and 20270101103000 on real PostgreSQL, one rolled-back transaction per test. Prices are made up.
// CI runs a DB suite only when it carries this exact line (tests.yml greps for it).
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
jest.mock('../models/db', () => jest.fn(() => { throw new Error('Migrations must use the supplied transaction'); }));
const replace = require('../models/migrations/20270101093000_home_bait_blocks_and_roach_list');
const keepEdits = require('../models/migrations/20270101103000_keep_office_edits_of_the_replaced_lists');
// A deploy runs both, in this order.
const migration = { up: async (trx) => { await replace.up(trx); await keepEdits.up(trx); } };

const [CONTRAC, TOMCAT, ANTAPEX, GENTROL] = ['Contrac Blox', 'Tomcat Bait Chunx with Bromethalin', 'Atticus Antapex WSG', 'Gentrol IGR'];
// The rows on file on 2027-01-01: product, amount, unit, amount per 1,000 sq ft, main product, note.
const TEKKO_NOTE = '[usage:once_per_package] Growth regulator: 2 fl oz per gallon at 1 gallon per 1,000 sq ft (2 fl oz per 1,000 sq ft), once per job (lasts 6 months)';
const roachOf = (antapexNote, gelNote) => [[ANTAPEX, 10, 'g', null, true, antapexNote], ['Advion Evolution Cockroach Gel Bait', 1, 'tube', null, true, gelNote],
  ['JT Eaton Double Jeopardy Glue Board (72-pack)', 4, 'boards', null, false, '4 glue boards: kitchen, bath(s), laundry'], ['Tekko Pro IGR', 2, 'fl_oz', 2, false, TEKKO_NOTE]];
const OLD_ROACH = {
  'Cockroach Treatment': roachOf('Crack & crevice treatment (1 x 10 g label dose)', 'Gel bait — kitchen, bath, utility areas'),
  'German Roach Cleanout': roachOf('Non-repellent crack-and-crevice support treatment. (1 x 10 g label dose)', 'Gel bait placement in hinges, cracks, appliances, and plumbing voids.'),
};
const ROACH = OLD_ROACH['Cockroach Treatment'];
const OLD_BAIT = [CONTRAC, 448, 'g', null, true, '4 blocks x 28 g per station, 4 stations per house (16 blocks)'];
const LISTS = ['Rodent Bait', 'Commercial Rodent Bait', 'Cockroach Treatment', 'German Roach Cleanout'];

postgres('home bait blocks and the roach list (live Postgres)', () => {
  jest.setTimeout(90000);
  let database;
  let trx;
  let ids;
  beforeAll(() => {
    if (!['localhost', '127.0.0.1'].includes(new URL(process.env.DATABASE_URL).hostname)) throw new Error('Use a local or CI database');
    database = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } });
  });
  afterAll(async () => { await database?.destroy(); });
  beforeEach(async () => {
    for (const level of ['log', 'warn']) jest.spyOn(console, level).mockImplementation(() => {});
    trx = await database.transaction();
    const names = [...new Set([CONTRAC, TOMCAT, GENTROL, ...ROACH.map(([name]) => name)])];
    await trx('products_catalog').whereIn('name', names).update({ name: trx.raw("'was ' || id::text") });
    const rows = await trx('products_catalog').insert(names.map((name) => ({ name, active: true }))).returning(['id', 'name']);
    ids = new Map(rows.map(({ id, name }) => [name, id]));
    await trx('service_product_usage').whereIn('service_type', LISTS).del();
    await store('Commercial Rodent Bait', [[CONTRAC, 8, 'blocks']]);
  });
  afterEach(async () => { jest.restoreAllMocks(); await trx.rollback(); });

  const store = (service_type, rows) => trx('service_product_usage').insert(rows.map(([name, usage_amount, usage_unit, usage_per_1000sf = null, is_primary = false, notes = null]) => (
    { service_type, product_id: ids.get(name), usage_amount, usage_unit, usage_per_1000sf, is_primary, notes })));
  const rowsOf = (service_type) => trx('service_product_usage').where({ service_type }).orderBy('id');
  const listOf = async (service_type) => (await trx('service_product_usage as u').join('products_catalog as p', 'p.id', 'u.product_id').where({ service_type }).orderBy(['p.name', 'u.notes']).select('p.name', 'usage_amount', 'usage_unit'))
    .map((row) => [row.name, Number(row.usage_amount), row.usage_unit]);

  test.each([[OLD_BAIT], [[CONTRAC, 4, 'blocks', null, true, '2-4 blocks per tamper-resistant station']], [[TOMCAT, 6, 'blocks', null, true, 'Homes: per station. Label maximum for rats is 6']]])('a home gets 4 Tomcat blocks a station in place of %j, and the commercial list stays', async (old) => {
    await store('Rodent Bait', [old]);
    await migration.up(trx);
    await migration.up(trx);
    expect(await listOf('Rodent Bait')).toEqual([[TOMCAT, 4, 'blocks']]);
    expect(await listOf('Commercial Rodent Bait')).toEqual([[CONTRAC, 8, 'blocks']]);
  });

  test.each(['Cockroach Treatment', 'German Roach Cleanout'])('%s: 7.5 g then 3.75 g of Antapex, and a quarter ounce of Gentrol on the first visit only', async (list) => {
    await store(list, OLD_ROACH[list]);
    await migration.up(trx);
    expect(await listOf(list)).toEqual([[ANTAPEX, 3.75, 'g'], [ANTAPEX, 3.75, 'g'], [GENTROL, 0.25, 'fl_oz']]);
    const { usageOncePerPackage } = require('../services/product-costing');
    const later = (await trx('service_product_usage').where({ service_type: list })).filter((row) => !usageOncePerPackage(row));
    expect(later.map((row) => [row.product_id, Number(row.usage_amount)])).toEqual([[ids.get(ANTAPEX), 3.75]]);
  });

  test('a list the office changed stays', async () => {
    await store('Rodent Bait', [[CONTRAC, 5, 'blocks']]);
    await store('Cockroach Treatment', [...ROACH.slice(1), [ANTAPEX, 12, 'g']]);
    await migration.up(trx);
    expect(await listOf('Rodent Bait')).toEqual([[CONTRAC, 5, 'blocks']]);
    expect(await listOf('Cockroach Treatment')).toHaveLength(4);
  });

  const edited = (row, field, value) => row.map((old, i) => (i === field ? value : old));
  test.each([
    ['an amount per 1,000 sq ft', 'Rodent Bait', [edited(OLD_BAIT, 3, 50)]],
    ['a once-a-job marker taken off', 'Cockroach Treatment', [...ROACH.slice(0, 3), edited(ROACH[3], 5, TEKKO_NOTE.replace('[usage:once_per_package] ', ''))]],
    ['another main product', 'Cockroach Treatment', [edited(ROACH[0], 4, false), ...ROACH.slice(1)]],
    ['a note', 'Rodent Bait', [edited(OLD_BAIT, 5, 'Ask the office first')]],
  ])('keeps an office edit that left the amount alone: %s', async (_what, list, rows) => {
    await store(list, rows);
    const before = await rowsOf(list);
    await migration.up(trx);
    await migration.up(trx);
    expect(await rowsOf(list)).toEqual(before);
  });

  test('a list changed after it was replaced stays', async () => {
    await store('Rodent Bait', [edited(OLD_BAIT, 3, 50)]);
    await replace.up(trx);
    await trx('service_product_usage').where({ service_type: 'Rodent Bait' }).update({ usage_amount: 5 });
    await keepEdits.up(trx);
    expect(await listOf('Rodent Bait')).toEqual([[TOMCAT, 5, 'blocks']]);
  });

  test('a list whose product was swapped after it was replaced stays', async () => {
    await store('Rodent Bait', [edited(OLD_BAIT, 3, 50)]);
    await replace.up(trx);
    await trx('service_product_usage').where({ service_type: 'Rodent Bait' }).update({ product_id: ids.get(ANTAPEX) });
    await keepEdits.up(trx);
    expect(await listOf('Rodent Bait')).toEqual([[ANTAPEX, 4, 'blocks']]);
  });
});
