// Migration 20270101093000 on real PostgreSQL, one rolled-back transaction per test. Prices are made up.
// CI runs a DB suite only when it carries this exact line (tests.yml greps for it).
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
jest.mock('../models/db', () => jest.fn(() => { throw new Error('Migrations must use the supplied transaction'); }));
const migration = require('../models/migrations/20270101093000_home_bait_blocks_and_roach_list');

const [CONTRAC, TOMCAT, ANTAPEX, GENTROL] = ['Contrac Blox', 'Tomcat Bait Chunx with Bromethalin', 'Atticus Antapex WSG', 'Gentrol IGR'];
const OLD_ROACH = [[ANTAPEX, 10, 'g'], ['Advion Evolution Cockroach Gel Bait', 1, 'tube'], ['JT Eaton Double Jeopardy Glue Board (72-pack)', 4, 'boards'], ['Tekko Pro IGR', 2, 'fl_oz']];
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
    jest.spyOn(console, 'log').mockImplementation(() => {});
    trx = await database.transaction();
    const names = [...new Set([CONTRAC, TOMCAT, GENTROL, ...OLD_ROACH.map(([name]) => name)])];
    await trx('products_catalog').whereIn('name', names).update({ name: trx.raw("'was ' || id::text") });
    const rows = await trx('products_catalog').insert(names.map((name) => ({ name, active: true }))).returning(['id', 'name']);
    ids = new Map(rows.map(({ id, name }) => [name, id]));
    await trx('service_product_usage').whereIn('service_type', LISTS).del();
    await store('Commercial Rodent Bait', [[CONTRAC, 8, 'blocks']]);
  });
  afterEach(async () => { jest.restoreAllMocks(); await trx.rollback(); });

  const store = (service_type, rows) => trx('service_product_usage').insert(rows.map(([name, usage_amount, usage_unit]) => ({ service_type, product_id: ids.get(name), usage_amount, usage_unit })));
  const listOf = async (service_type) => (await trx('service_product_usage as u').join('products_catalog as p', 'p.id', 'u.product_id').where({ service_type }).orderBy(['p.name', 'u.notes']).select('p.name', 'usage_amount', 'usage_unit'))
    .map((row) => [row.name, Number(row.usage_amount), row.usage_unit]);

  test.each([[[CONTRAC, 448, 'g']], [[CONTRAC, 4, 'blocks']], [[TOMCAT, 6, 'blocks']]])('a home gets 4 Tomcat blocks a station in place of %j, and the commercial list stays', async (old) => {
    await store('Rodent Bait', [old]);
    await migration.up(trx);
    await migration.up(trx);
    expect(await listOf('Rodent Bait')).toEqual([[TOMCAT, 4, 'blocks']]);
    expect(await listOf('Commercial Rodent Bait')).toEqual([[CONTRAC, 8, 'blocks']]);
  });

  test.each(['Cockroach Treatment', 'German Roach Cleanout'])('%s: 7.5 g then 3.75 g of Antapex, and a quarter ounce of Gentrol on the first visit only', async (list) => {
    await store(list, OLD_ROACH);
    await migration.up(trx);
    expect(await listOf(list)).toEqual([[ANTAPEX, 3.75, 'g'], [ANTAPEX, 3.75, 'g'], [GENTROL, 0.25, 'fl_oz']]);
    const { usageOncePerPackage } = require('../services/product-costing');
    const later = (await trx('service_product_usage').where({ service_type: list })).filter((row) => !usageOncePerPackage(row));
    expect(later.map((row) => [row.product_id, Number(row.usage_amount)])).toEqual([[ids.get(ANTAPEX), 3.75]]);
  });

  test('a list the office changed stays', async () => {
    await store('Rodent Bait', [[CONTRAC, 5, 'blocks']]);
    await store('Cockroach Treatment', [...OLD_ROACH.slice(1), [ANTAPEX, 12, 'g']]);
    await migration.up(trx);
    expect(await listOf('Rodent Bait')).toEqual([[CONTRAC, 5, 'blocks']]);
    expect(await listOf('Cockroach Treatment')).toHaveLength(4);
  });
});
