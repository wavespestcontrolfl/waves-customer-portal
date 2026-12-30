// Migration 20261231120000 on the migrated database, inside a transaction that is rolled back. Skips without DATABASE_URL; CI runs it.
const migration = require('../models/migrations/20261231120000_product_service_tags');
const { SERVICE_LINE_IDS } = require('../services/service-report/service-line-configs');

const SKIP = !process.env.DATABASE_URL;
(SKIP ? describe.skip : describe)('product service tags', () => {
  const db = require('../models/db');
  const NAMES = migration.CHANGES.map(({ name }) => name);
  const json = (value) => (value ? JSON.stringify(value) : null);
  let trx;
  beforeEach(async () => {
    trx = await db.transaction();
    await trx('products_catalog').whereIn('name', NAMES).update({ name: trx.raw("'was ' || name") });
    jest.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(async () => { jest.restoreAllMocks(); await trx.rollback(); });
  afterAll(() => db.destroy());

  const add = (name, lines) => trx('products_catalog').insert({ name, category: 'insecticide', active: true, service_lines: json(lines) });
  const tags = async () => Object.fromEntries((await trx('products_catalog').whereIn('name', NAMES).select('name', 'service_lines')).map((row) => [row.name, row.service_lines]));
  const events = async () => (await trx('audit_log').where({ action: 'migration:20261231120000_product_service_tags' })).length;

  test('each product gets its service once, with one record each', async () => {
    for (const { name, before } of migration.CHANGES) await add(name, before);
    const already = await events();
    await migration.up(trx);
    await migration.up(trx);
    expect(await tags()).toEqual(Object.fromEntries(migration.CHANGES.map(({ name, after }) => [name, after])));
    expect(await events()).toBe(already + migration.CHANGES.length);
  });

  test('a tag the office changed is left alone', async () => {
    await add('Conserve SC', ['pest', 'lawn']);
    await add('Extinguish Plus', ['lawn']);
    const already = await events();
    await migration.up(trx);
    expect(await tags()).toEqual({ 'Conserve SC': ['pest', 'lawn'], 'Extinguish Plus': ['lawn'] });
    expect(await events()).toBe(already);
  });
});

test('every tag is a service line, and each product is listed once', () => {
  const names = migration.CHANGES.map(({ name }) => name);
  expect(new Set(names).size).toBe(names.length);
  migration.CHANGES.forEach(({ after }) => after.forEach((line) => expect(SERVICE_LINE_IDS).toContain(line)));
});

test('a rate per 1,000 sq ft with no reviewed use does not become the shrub default', () => {
  const { resolveProductUseSites } = require('../services/product-use-rates');
  const tagOf = (name) => migration.CHANGES.find((change) => change.name === name).after;
  const conserve = { label_verified_at: '2026-01-01', default_rate_per_1000: 1.2, rate_unit: 'fl_oz' };
  for (const name of ['Conserve SC', 'Safari 20 SG', 'Mainspring GNL Insecticide']) {
    expect(resolveProductUseSites({ ...conserve, service_lines: tagOf(name) }, { serviceLine: 'tree_shrub' }).defaultSite).toBeNull();
  }
  expect(resolveProductUseSites({ ...conserve, service_lines: ['tree_shrub'] }, { serviceLine: 'tree_shrub' }).defaultSite).not.toBeNull();
});
