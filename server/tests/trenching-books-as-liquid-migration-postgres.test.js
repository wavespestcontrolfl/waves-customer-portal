// CI's DB-gated pass runs this against PostgreSQL. Fixture data lives in a unique schema dropped after the suite.
const SKIP = !process.env.DATABASE_URL;
const knex = require('knex');
const { randomUUID } = require('crypto');
const migration = require('../models/migrations/20261228100000_trenching_books_as_liquid_treatment');

(SKIP ? describe.skip : describe)('a trenching quote books as Liquid Treatment', () => {
  let database;
  const schema = `trenching_liquid_${randomUUID().replaceAll('-', '')}`;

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

  const seed = (liquid = {}) => database('services').insert([
    { id: randomUUID(), service_key: 'termite_trenching', name: 'Termite Trenching Service', is_active: true, engine_keys: JSON.stringify(['trenching']) },
    { id: randomUUID(), service_key: 'termite_liquid', name: 'Termite Liquid Treatment Service', is_active: true, engine_keys: null, ...liquid },
  ]);
  const run = (step) => database.transaction((trx) => migration[step](trx));
  const links = async () => Object.fromEntries((await database('services').select('service_key', 'engine_keys')).map((row) => [row.service_key, row.engine_keys]));

  test('the link moves once, and comes back with the undo', async () => {
    await seed();
    await run('up');
    expect(await links()).toEqual({ termite_trenching: null, termite_liquid: ['trenching'] });
    await run('up');
    expect(await links()).toEqual({ termite_trenching: null, termite_liquid: ['trenching'] });
    await run('down');
    expect(await links()).toEqual({ termite_trenching: ['trenching'], termite_liquid: null });
  });

  test('links the office added stay on Liquid Treatment', async () => {
    await seed({ engine_keys: JSON.stringify(['office_key']) });
    await run('up');
    expect(await links()).toEqual({ termite_trenching: null, termite_liquid: ['office_key', 'trenching'] });
  });

  test('nothing moves while Liquid Treatment is turned off', async () => {
    await seed({ is_active: false });
    await run('up');
    expect(await links()).toEqual({ termite_trenching: ['trenching'], termite_liquid: null });
    await run('down');
    expect(await links()).toEqual({ termite_trenching: ['trenching'], termite_liquid: null });
  });
});
