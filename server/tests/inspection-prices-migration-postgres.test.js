// CI's DB-gated pass runs this against PostgreSQL. Fixture data lives in a unique schema dropped after the suite.
const SKIP = !process.env.DATABASE_URL;
const knex = require('knex');
const { randomUUID } = require('crypto');
const migration = require('../models/migrations/20261228130500_inspection_prices');

(SKIP ? describe.skip : describe)('inspection prices', () => {
  let database;
  const schema = `inspection_${randomUUID().replaceAll('-', '')}`;
  const TERMITE = { name: 'Termite Inspection Service', is_active: false, is_archived: false, base_price: 0, booking_enabled: true, customer_visible: true };
  const NOTE = 'Free for WaveGuard members. $75 for non-members.';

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

  const seed = (service_key, values) => database('services').insert({ id: randomUUID(), service_key, ...values });
  const run = (step) => database.transaction((trx) => migration[step](trx));
  const termite = async () => {
    const row = await database('services').where({ service_key: 'termite_inspection' }).first(...Object.keys(TERMITE));
    return { ...row, base_price: Number(row.base_price) };
  };
  const note = async () => (await database('services').where({ service_key: 'lawn_inspection' }).first('internal_notes')).internal_notes;

  test('Termite Inspection turns on for staff only, at $75, and the assessment note says free', async () => {
    await seed('termite_inspection', TERMITE);
    await seed('lawn_inspection', { name: 'Waves Assessment', is_active: true, is_archived: false, base_price: 0, internal_notes: NOTE });
    await run('up');
    expect(await termite()).toEqual({ ...TERMITE, is_active: true, base_price: 75, booking_enabled: false, customer_visible: false });
    expect(await note()).toBe('Free for everyone.');
    await run('down');
    expect(await termite()).toEqual(TERMITE);
    expect(await note()).toBe(NOTE);
  });

  test("the office's own price stays, going up", async () => {
    await seed('termite_inspection', { ...TERMITE, is_active: true, base_price: 95 });
    await run('up');
    expect(await termite()).toMatchObject({ is_active: true, base_price: 95, booking_enabled: true });
  });

  test("the office's own price stays, coming back", async () => {
    await seed('termite_inspection', TERMITE);
    await run('up');
    await database('services').update({ base_price: 99 });
    await run('down');
    expect(await termite()).toMatchObject({ is_active: true, base_price: 99 });
  });
});
