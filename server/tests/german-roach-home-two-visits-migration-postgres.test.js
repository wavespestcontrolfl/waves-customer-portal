// 20261226200000_german_roach_home_two_visits on PostgreSQL, in a schema of its own that is dropped after the suite.
const SKIP = !process.env.DATABASE_URL;
const knex = require('knex');
const { randomUUID } = require('crypto');
const migration = require('../models/migrations/20261226200000_german_roach_home_two_visits');

const OLD_ROW = { price_range_max: '550.00', description: 'Severity-based German cockroach cleanout.', internal_notes: 'Severity tiers' };
const CONFIG = { config_key: 'onetime_german_roach', name: 'German Roach Treatment', category: 'one_time', data: { base: 450, floor: 400, setup_charge: 100 }, sort_order: 10 };

jest.setTimeout(30000);
(SKIP ? describe.skip : describe)('german roach home two visits migration on PostgreSQL', () => {
  let database;
  const schema = `german_roach_${randomUUID().replaceAll('-', '')}`;
  const tables = ['services', 'pricing_config'];
  const service = () => database('services').where({ service_key: 'german_roach' }).first('price_range_max', 'price_range_min', 'base_price', 'description', 'internal_notes');
  const config = () => database('pricing_config').where({ config_key: 'onetime_german_roach' }).first();

  beforeAll(async () => {
    database = knex({ client: 'pg', connection: process.env.DATABASE_URL, searchPath: [schema], pool: { min: 0, max: 2 } });
    await database.raw('CREATE SCHEMA ??', [schema]);
    for (const table of tables) await database.raw('CREATE TABLE ??.?? AS SELECT * FROM public.?? WITH NO DATA', [schema, table, table]);
    await database.raw('ALTER TABLE ??.pricing_config ADD UNIQUE (config_key)', [schema]);
    await database.raw('CREATE TABLE ??.pricing_config_audit (LIKE public.pricing_config_audit)', [schema]);
    await database.raw('ALTER TABLE ??.pricing_config_audit DROP COLUMN id, DROP COLUMN changed_at, ADD COLUMN id serial, ADD COLUMN changed_at timestamptz DEFAULT now()', [schema]);
  });
  beforeEach(async () => {
    for (const table of [...tables, 'pricing_config_audit']) await database.raw('TRUNCATE TABLE ??.??', [schema, table]);
    await database('services').insert({ id: randomUUID(), service_key: 'german_roach', name: 'German Roach Cleanout Service', base_price: 350, price_range_min: 350, ...OLD_ROW });
    await database('pricing_config').insert({ id: randomUUID(), ...CONFIG, data: JSON.stringify(CONFIG.data) });
  });
  afterAll(async () => {
    await database.raw('DROP SCHEMA ?? CASCADE', [schema]);
    await database.destroy();
  });

  test('up quotes one home price and removes the unread setting; down puts both back exactly', async () => {
    const before = { service: await service(), config: await config() };
    await migration.up(database);
    expect(await service()).toMatchObject({ price_range_max: '350.00', price_range_min: '350.00', base_price: '350.00' });
    expect((await service()).description).not.toMatch(/severity/i);
    expect(await config()).toBeUndefined();
    await migration.up(database); // a second run changes nothing
    expect(await database('pricing_config_audit').count('* as n').first()).toMatchObject({ n: '2' });
    await migration.down(database);
    expect(await service()).toEqual(before.service);
    expect(await config()).toEqual(before.config);
    await migration.up(database);
    expect((await service()).price_range_max).toBe('350.00');
  });

  test('down leaves a row an admin has edited since', async () => {
    await migration.up(database);
    await database('services').where({ service_key: 'german_roach' }).update({ description: 'Edited by staff' });
    await migration.down(database);
    expect(await service()).toMatchObject({ price_range_max: '350.00', description: 'Edited by staff' });
  });
});
