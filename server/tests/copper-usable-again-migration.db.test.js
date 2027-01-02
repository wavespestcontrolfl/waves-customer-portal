// Southern Ag Copper on again, on real PostgreSQL, one rolled-back transaction per test.
// CI runs a DB suite only when it carries this exact line (tests.yml greps for it).
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
jest.mock('../models/db', () => jest.fn(() => { throw new Error('Migrations must use the supplied transaction'); }));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
const migration = require('../models/migrations/20270102050000_copper_usable_again');

const NAME = 'Southern Ag Copper Fungicide 27.15%';

postgres('Southern Ag Copper usable again (live Postgres)', () => {
  let database;
  let trx;
  beforeAll(() => {
    if (!['localhost', '127.0.0.1'].includes(new URL(process.env.DATABASE_URL).hostname)) throw new Error('Use a local or CI database');
    database = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } });
  });
  afterAll(async () => { await database?.destroy(); });
  beforeEach(async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    trx = await database.transaction();
    await trx('products_catalog').where({ name: NAME }).update({ name: trx.raw("'was ' || id::text") });
  });
  afterEach(async () => { jest.restoreAllMocks(); await trx.rollback(); });

  const add = async (fields = {}) => (await trx('products_catalog').insert({
    name: NAME, category: 'fungicide', epa_reg_number: '10465-3-829', active: false, tech_selectable: false,
    inventory_on_hand: 12, inventory_unit: 'fl_oz', service_lines: JSON.stringify(['lawn']), ...fields,
  }).returning('*'))[0];
  const read = (row) => trx('products_catalog').where({ id: row.id }).first();
  const audits = (row) => trx('audit_log').where({ resource_id: String(row.id) });

  test('a technician can pick it on lawn and shrub visits, its stock is kept, and it is audited once', async () => {
    const row = await add();
    await migration.up(trx);
    await migration.up(trx);
    const now = await read(row);
    expect(now).toMatchObject({ active: true, tech_selectable: true, service_lines: ['lawn', 'tree_shrub'] });
    expect(Number(now.inventory_on_hand)).toBe(12);
    const trail = await audits(row);
    expect(trail).toHaveLength(1);
    expect(trail[0].metadata.before).toEqual({ active: false, tech_selectable: false, service_lines: ['lawn'] });
  });

  test('a row with another registration is left off', async () => {
    const row = await add({ epa_reg_number: '10465-3' });
    await migration.up(trx);
    expect(await read(row)).toMatchObject({ active: false, service_lines: ['lawn'] });
    expect(await audits(row)).toHaveLength(0);
  });
});
