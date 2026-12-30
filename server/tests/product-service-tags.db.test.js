// Migrations 20261231120000 and 20261231121000 on the migrated database, inside a transaction that is rolled back. Skips without DATABASE_URL; CI runs it.
const migration = require('../models/migrations/20261231120000_product_service_tags');
const shrubTags = require('../models/migrations/20261231121000_shrub_tags_check_label');
const { SERVICE_LINE_IDS } = require('../services/service-report/service-line-configs');

const finalTag = ({ name, after }) => (shrubTags.NAMES.includes(name) ? shrubTags.AFTER : after);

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
  const events = async () => (await trx('audit_log').whereIn('action', ['migration:20261231120000_product_service_tags', 'migration:20261231121000_shrub_tags_check_label'])).length;

  test('each product gets its service once, with one record each', async () => {
    for (const { name, before } of migration.CHANGES) await add(name, before);
    const already = await events();
    for (const step of [migration, shrubTags, migration, shrubTags]) await step.up(trx);
    expect(await tags()).toEqual(Object.fromEntries(migration.CHANGES.map((change) => [change.name, finalTag(change)])));
    expect(await events()).toBe(already + migration.CHANGES.length + shrubTags.NAMES.length);
  });

  test('a tag the office changed is left alone', async () => {
    await add('Conserve SC', ['pest', 'lawn']);
    await add('Extinguish Plus', ['lawn']);
    const already = await events();
    await migration.up(trx);
    await shrubTags.up(trx);
    expect(await tags()).toEqual({ 'Conserve SC': ['pest', 'lawn'], 'Extinguish Plus': ['lawn'] });
    expect(await events()).toBe(already);
  });
});

test('every tag is a service line, and each product is listed once', () => {
  const names = migration.CHANGES.map(({ name }) => name);
  expect(new Set(names).size).toBe(names.length);
  migration.CHANGES.forEach(({ after }) => after.forEach((line) => expect(SERVICE_LINE_IDS).toContain(line)));
});

test('an unreviewed catalog rate does not become the shrub default', () => {
  const { resolveProductUseSites } = require('../services/product-use-rates');
  const shrub = migration.CHANGES.map(finalTag).filter((lines) => lines.includes('tree_shrub'));
  expect(shrub).toHaveLength(20);
  for (const rate of [{ default_rate_per_1000: 1.2, rate_unit: 'fl_oz' }, { default_rate: '0.06-0.12', default_unit: 'fl_oz/gal' }]) {
    const offered = (lines) => resolveProductUseSites({ label_verified_at: '2026-01-01', ...rate, service_lines: lines }, { serviceLine: 'tree_shrub' }).sites;
    expect(offered(['tree_shrub'])).toHaveLength(1);
    shrub.forEach((lines) => expect(offered(lines)).toEqual([]));
  }
});
