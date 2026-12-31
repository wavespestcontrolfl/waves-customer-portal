// Migration 20261230220000 on the migrated database, inside a transaction that is rolled back. Skips without DATABASE_URL; CI runs it.
const migration = require('../models/migrations/20261230220000_snapshot_gravex_crosscheck_records');
const { SERVICE_LINE_IDS } = require('../services/service-report/service-line-configs');

const SKIP = !process.env.DATABASE_URL;
(SKIP ? describe.skip : describe)('Snapshot, Gravex and Crosscheck records', () => {
  const db = require('../models/db');
  const NAMES = migration.CHANGES.map(({ name }) => name);
  let trx;
  beforeEach(async () => {
    trx = await db.transaction();
    await trx('products_catalog').whereIn('name', NAMES).update({ name: trx.raw("'was ' || name") });
    jest.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(async () => { jest.restoreAllMocks(); await trx.rollback(); });
  afterAll(() => db.destroy());

  const add = (name, values) => trx('products_catalog').insert({ name, category: 'test', active: true, ...Object.fromEntries(Object.entries(values).map(([k, v]) => [k, JSON.stringify(v)])) });
  const read = (name) => trx('products_catalog').where({ name }).first('active', 'service_lines', 'target_pests');
  const events = async () => (await trx('audit_log').where({ action: 'migration:20261230220000_snapshot_gravex_crosscheck_records' })).length;

  test('each record is corrected once, stays active and is on the record', async () => {
    for (const { name, column, before } of migration.CHANGES) await add(name, { [column]: before });
    const already = await events();
    await migration.up(trx);
    await migration.up(trx);
    expect(await read('Snapshot 2.5TG')).toMatchObject({ active: true, service_lines: ['tree_shrub'] });
    expect(await read('Gravex 20 EW')).toMatchObject({ active: true, target_pests: ['Brown patch', 'Gray leaf spot', 'Dollar spot'] });
    expect(await read('LESCO Crosscheck Plus')).toMatchObject({ active: true, target_pests: ['Fire ants', 'Ants', 'Fleas', 'Ticks'] });
    expect(await events()).toBe(already + 3);
    expect(SERVICE_LINE_IDS).toContain('tree_shrub');
  });

  test('a record the office edited is left alone, and said so', async () => {
    await add('Snapshot 2.5TG', { service_lines: ['lawn', 'tree_shrub'] });
    await add('Gravex 20 EW', { target_pests: ['Rust'] });
    const already = await events();
    await migration.up(trx);
    expect((await read('Snapshot 2.5TG')).service_lines).toEqual(['lawn', 'tree_shrub']);
    expect((await read('Gravex 20 EW')).target_pests).toEqual(['Rust']);
    expect(await events()).toBe(already);
    expect(console.warn).toHaveBeenCalledTimes(3);
  });
});
