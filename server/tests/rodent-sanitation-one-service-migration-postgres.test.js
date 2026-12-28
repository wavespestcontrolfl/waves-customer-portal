// CI's DB-gated pass runs this against PostgreSQL. Fixture data lives in a unique schema dropped after the suite.
const SKIP = !process.env.DATABASE_URL;
const knex = require('knex');
const { randomUUID } = require('crypto');
const migration = require('../models/migrations/20261228120000_rodent_sanitation_one_service');

(SKIP ? describe.skip : describe)('rodent sanitation becomes one service', () => {
  let database;
  const schema = `sanitation_one_${randomUUID().replaceAll('-', '')}`;
  const OLD = { name: 'Rodent Sanitation Service — Standard', short_name: 'Sanitize Std', min_duration_minutes: 240, max_duration_minutes: 360,
    description: 'Standard-tier dropping cleanup with bleach.', engine_keys: null };
  const NEW = { name: 'Rodent Sanitation Service', short_name: 'Rodent Sanitation', min_duration_minutes: 120, max_duration_minutes: 720, engine_keys: ['rodent_sanitation'] };

  beforeAll(async () => {
    database = knex({ client: 'pg', connection: process.env.DATABASE_URL, searchPath: [schema], pool: { min: 0, max: 2 } });
    await database.raw('CREATE SCHEMA ??', [schema]);
    for (const table of ['services', 'system_settings']) await database.raw('CREATE TABLE ??.?? AS SELECT * FROM public.?? WITH NO DATA', [schema, table, table]);
  });
  beforeEach(async () => {
    await database('services').del();
    await database('system_settings').del();
  });
  afterAll(async () => {
    await database.raw('DROP SCHEMA ?? CASCADE', [schema]);
    await database.destroy();
  });

  const seed = (over = {}) => database('services').insert({ id: randomUUID(), service_key: 'rodent_sanitation_standard', is_active: true, ...OLD, ...over });
  const run = (step) => database.transaction((trx) => migration[step](trx));
  const row = () => database('services').where({ service_key: 'rodent_sanitation_standard' }).first(...Object.keys(OLD));

  test('the row changes once, and comes back with the undo', async () => {
    await seed();
    await run('up');
    expect(await row()).toMatchObject(NEW);
    await run('up');
    expect(await row()).toMatchObject(NEW);
    await run('down');
    expect(await row()).toEqual(OLD);
  });

  test("the office's own words and times stay, going and coming back", async () => {
    const own = { name: 'Attic Cleanup', max_duration_minutes: 500 };
    await seed(own);
    await run('up');
    expect(await row()).toMatchObject({ ...NEW, ...own });
    await run('down');
    expect(await row()).toEqual({ ...OLD, ...own });
  });

  test('a quote never has two services to book as', async () => {
    await seed();
    await database('services').insert({ id: randomUUID(), service_key: 'other', name: 'Other', is_active: true, engine_keys: JSON.stringify(['rodent_sanitation']) });
    await run('up');
    expect((await row()).engine_keys).toBeNull();
  });
});
