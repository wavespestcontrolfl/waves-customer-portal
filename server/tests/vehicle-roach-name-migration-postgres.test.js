// CI's DB-gated pass runs this against PostgreSQL. Fixture data lives in a unique schema dropped after the suite.
const SKIP = !process.env.DATABASE_URL;
const knex = require('knex');
const { randomUUID } = require('crypto');
const migration = require('../models/migrations/20261228140500_vehicle_roach_named_cockroach_treatment');

(SKIP ? describe.skip : describe)('the vehicle job is named as a Cockroach Treatment', () => {
  let database;
  const schema = `vehicle_roach_${randomUUID().replaceAll('-', '')}`;
  const { SERVICE_KEY, BEFORE, AFTER } = migration._test;

  beforeAll(async () => {
    database = knex({ client: 'pg', connection: process.env.DATABASE_URL, searchPath: [schema], pool: { min: 0, max: 2 } });
    await database.raw('CREATE SCHEMA ??', [schema]);
    await database.raw('CREATE TABLE ??.services AS SELECT * FROM public.services WITH NO DATA', [schema]);
  });
  beforeEach(() => database('services').del());
  afterAll(async () => {
    await database.raw('DROP SCHEMA ?? CASCADE', [schema]);
    await database.destroy();
  });

  const seed = (over = {}) => database('services').insert({ id: randomUUID(), service_key: SERVICE_KEY, base_price: 199, is_active: true, ...BEFORE, ...over });
  const row = () => database('services').first('name', 'short_name', 'base_price', 'is_active');

  test('only the name changes, and the undo brings it back', async () => {
    await seed();
    await migration.up(database);
    await migration.up(database);
    expect(await row()).toEqual({ ...AFTER, base_price: '199.00', is_active: true });
    await migration.down(database);
    expect(await row()).toEqual({ ...BEFORE, base_price: '199.00', is_active: true });
  });

  test("the office's own name stays, going and coming back", async () => {
    await seed({ name: 'Car Roach Job' });
    await migration.up(database);
    await migration.down(database);
    expect((await row()).name).toBe('Car Roach Job');
  });
});
