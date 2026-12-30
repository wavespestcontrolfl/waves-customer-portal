// Migrations 20261231120000, 20261231121000 and 20261231122000 on the migrated database, inside a transaction that is rolled back. Skips without DATABASE_URL; CI runs it.
const migration = require('../models/migrations/20261231120000_product_service_tags');
const shrubTags = require('../models/migrations/20261231121000_shrub_tags_check_label');
const singleAgain = require('../models/migrations/20261231122000_shrub_tags_single_again');
const { SERVICE_LINE_IDS } = require('../services/service-report/service-line-configs');

const STEPS = [migration, shrubTags, singleAgain];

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
  const events = async () => (await trx('audit_log').whereIn('action', ['migration:20261231120000_product_service_tags', 'migration:20261231121000_shrub_tags_check_label', 'migration:20261231122000_shrub_tags_single_again'])).length;

  test('each product gets its service once, with one record each', async () => {
    for (const { name, before } of migration.CHANGES) await add(name, before);
    const already = await events();
    for (const step of STEPS) await step.up(trx);
    expect(await tags()).toEqual(Object.fromEntries(migration.CHANGES.map(({ name, after }) => [name, after])));
    expect(await events()).toBe(already + migration.CHANGES.length + 2 * shrubTags.NAMES.length);
  });

  test('a tag the office changed is left alone', async () => {
    await add('Conserve SC', ['pest', 'lawn']);
    await add('Extinguish Plus', ['lawn']);
    await add('Distance IGR', ['tree_shrub']);
    for (const step of STEPS) await step.up(trx);
    expect(await tags()).toEqual({ 'Conserve SC': ['pest', 'lawn'], 'Extinguish Plus': ['lawn'], 'Distance IGR': ['tree_shrub'] });
  });
});

test('every tag is a service line, and each product is listed once', () => {
  const names = migration.CHANGES.map(({ name }) => name);
  expect(new Set(names).size).toBe(names.length);
  migration.CHANGES.forEach(({ after }) => after.forEach((line) => expect(SERVICE_LINE_IDS).toContain(line)));
});

describe('what a tag does to a rate', () => {
  const { resolveProductUseSites } = require('../services/product-use-rates');
  const tagOf = (name) => migration.CHANGES.find((change) => change.name === name).after;
  const onShrubs = (name, rate) => resolveProductUseSites({ label_verified_at: '2026-01-01', ...rate, service_lines: tagOf(name) }, { serviceLine: 'tree_shrub' });

  test.each(['Conserve SC', 'Safari 20 SG', 'Mainspring GNL Insecticide'])('the lawn rate of %s is not offered for shrubs', (name) => {
    expect(onShrubs(name, { default_rate_per_1000: 1.2, rate_unit: 'fl_oz' }).defaultSite).toBeNull();
  });

  test('a rate per gallon keeps the maximum the over-label alert reads', () => {
    expect(onShrubs('Distance IGR', { default_rate: '0.06-0.08', default_unit: 'fl_oz/gal' }).sites).toMatchObject([{ basis: 'per_gallon', rateMax: 0.08 }]);
  });
});
