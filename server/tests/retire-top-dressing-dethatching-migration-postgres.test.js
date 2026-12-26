// Opt-in PostgreSQL regression. Every write stays inside a disposable schema.
// Lawn top dressing and dethatching: the service rows are switched off and kept, the price rows go, a second up
// changes nothing, plugging is untouched, and down() puts back exactly what was there.
const knex = require('knex');
const { randomUUID } = require('node:crypto');
const migration = require('../models/migrations/20261226190000_retire_top_dressing_dethatching');

const connection = process.env.APP_TEST_DATABASE_URL;
const postgres = connection ? describe : describe.skip;
const schema = `retire_lawn_work_migration_${randomUUID().replaceAll('-', '')}`;
const KEYS = ['dethatching', 'plugging', 'top_dressing'];
const CONFIG = ['onetime_dethatch', 'onetime_plugging', 'onetime_topdress'];
let admin;
let db;

const flags = () => db('services').whereIn('service_key', KEYS).orderBy('service_key')
  .select('service_key', 'is_active', 'customer_visible', 'public_quote_selectable');
const config = () => db('pricing_config').whereIn('config_key', CONFIG).orderBy('config_key')
  .select('config_key', 'name', 'category', 'sort_order', 'description', 'data');

postgres('retire top dressing and dethatching migration (PostgreSQL)', () => {
  beforeAll(async () => {
    const target = new URL(connection);
    const privateQa = /^\/waves_qa_[a-f0-9]{32}$/.test(target.pathname);
    const ci = process.env.CI === 'true'
      && ['localhost', '127.0.0.1'].includes(target.hostname)
      && target.pathname === '/waves_test';
    if (!privateQa && !ci) throw new Error('Use a verified private QA database or the isolated CI database');

    admin = knex({ client: 'pg', connection, pool: { min: 0, max: 1 } });
    await admin.schema.createSchema(schema);
    db = knex({ client: 'pg', connection, searchPath: [schema], pool: { min: 0, max: 2 } });
    for (const table of ['services', 'pricing_config', 'pricing_config_audit']) {
      await db.raw('CREATE TABLE ?? (LIKE ?? INCLUDING ALL)', [table, `public.${table}`]);
    }
    // Both offered, with their own flags.
    await db('services').insert(KEYS.map((key) => ({
      service_key: key, name: key, category: 'lawn_care', is_active: true, customer_visible: true, public_quote_selectable: key !== 'top_dressing',
    })));
    // Prices an operator changed, never the shipped defaults.
    await db('pricing_config').insert([
      { config_key: 'onetime_topdress', name: 'Custom top dressing', category: 'one_time', sort_order: 41, description: 'edited', data: JSON.stringify({ eighth_floor: 275 }) },
      { config_key: 'onetime_dethatch', name: 'Custom dethatching', category: 'one_time', sort_order: 42, data: JSON.stringify({ floor: 165 }) },
    ]);
    await db('pricing_config').insert({ config_key: 'onetime_plugging', name: 'Lawn Plugging Service', category: 'one_time', sort_order: 16, data: JSON.stringify({ floor: 250 }) });
    await db('pricing_config_audit').del();
  }, 30000);

  afterAll(async () => {
    await db?.destroy();
    if (admin) {
      await admin.schema.dropSchemaIfExists(schema, true);
      await admin.destroy();
    }
  });

  test('up switches both off, a repeat changes nothing, and down restores every value', async () => {
    const before = { flags: await flags(), config: await config() };
    expect(before.config).toHaveLength(3);

    await migration.up(db);
    await migration.up(db);
    const off = { is_active: false, customer_visible: false, public_quote_selectable: false };
    expect(await flags()).toEqual([
      { service_key: 'dethatching', ...off },
      { service_key: 'plugging', is_active: true, customer_visible: true, public_quote_selectable: true },
      { service_key: 'top_dressing', ...off },
    ]);
    expect((await config()).map((row) => row.config_key)).toEqual(['onetime_plugging']);
    expect(await db('pricing_config_audit').orderBy('config_key').pluck('config_key')).toEqual(
      ['onetime_dethatch', 'onetime_topdress', 'service:dethatching', 'service:top_dressing'],
    );

    await migration.down(db);
    expect({ flags: await flags(), config: await config() }).toEqual(before);
  });

  test('down leaves a row that was missing missing, and a service that was off, off', async () => {
    await db('pricing_config').where({ config_key: 'onetime_topdress' }).del();
    await db('services').where({ service_key: 'top_dressing' }).update({ is_active: false, customer_visible: false });
    await db('services').where({ service_key: 'dethatching' }).update({ is_active: false });
    const before = { flags: await flags(), config: await config() };
    await migration.up(db);
    await migration.down(db);
    await migration.down(db);
    expect({ flags: await flags(), config: await config() }).toEqual(before);
    expect(before.config.map((row) => row.config_key)).toEqual(['onetime_dethatch', 'onetime_plugging']);
  });
});
