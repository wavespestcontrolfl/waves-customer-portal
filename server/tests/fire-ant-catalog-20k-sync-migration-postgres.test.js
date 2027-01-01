/**
 * 20261130031500 — Sync `area_addon_fire_ant_yard` catalog metadata with 20k sq ft tiers.
 *
 * Includes unit fake-knex tests and real PostgreSQL throwaway-schema verification
 * (auto-discovered via REPAIR_TEST_DATABASE_URL by .github/workflows/tests.yml).
 */
const { randomUUID } = require('crypto');
const knexLib = require('knex');

const migration = require('../models/migrations/20261130031500_fire_ant_catalog_20k_sync');
const { AREA_ADDONS } = require('../services/pricing-engine/constants');
const { priceAreaAddOn } = require('../services/pricing-engine');
// The prices here were worked out with 20 minutes of driving. price-drive-time-12.test.js has the prices at today's 12.
require('../services/pricing-engine/constants').GLOBAL.DRIVE_TIME = 20;

function fakeKnex(db) {
  const knex = (table) => {
    const rows = () => (db[table] = db[table] || []);
    const filters = [];
    const matches = (r) => filters.every((f) => f(r));
    const q = {
      where(cond) { filters.push((r) => Object.entries(cond).every(([k, v]) => r[k] === v)); return q; },
      async first() {
        const hit = rows().find(matches);
        return hit ? { ...hit } : null;
      },
      async update(patch) { let n = 0; for (const r of rows()) if (matches(r)) { Object.assign(r, patch); n++; } return n; },
      async insert(row) { rows().push({ id: rows().length + 1, ...row }); return [row]; },
      async del() { const keep = rows().filter((r) => !matches(r)); const n = rows().length - keep.length; db[table] = keep; return n; },
    };
    return q;
  };
  knex.schema = { hasTable: async (t) => t in db };
  return knex;
}

const seedCatalogRow = () => ({
  service_key: migration.CATALOG_SERVICE_KEY,
  name: 'Fire Ant Yard Treatment',
  category: 'lawn_care',
  billing_type: 'one_time',
  ...migration.OLD_CATALOG,
});

describe('20261130031500 fire_ant_yard catalog 20k sync (no database)', () => {
  test('NEW_CATALOG matches live 20,000 sq ft engine price and on-site duration', () => {
    const cfg = AREA_ADDONS.items.fire_ant_yard;
    const topTier = cfg.tiers[cfg.tiers.length - 1];
    expect(topTier).toBe(20000);
    const savedGate = process.env.GATE_AREA_ADDONS;
    process.env.GATE_AREA_ADDONS = 'true';
    let maxPrice;
    try {
      maxPrice = priceAreaAddOn('fire_ant_yard', { areaSqFt: topTier, visitContext: 'standalone', grassType: 'st_augustine' }).price;
    } finally {
      if (savedGate === undefined) delete process.env.GATE_AREA_ADDONS;
      else process.env.GATE_AREA_ADDONS = savedGate;
    }
    const onSite = cfg.setupMin + cfg.minPer1000 * (topTier / 1000);
    expect(migration.NEW_CATALOG.price_range_max).toBe(maxPrice);
    expect(migration.NEW_CATALOG.default_duration_minutes).toBe(Math.max(30, Math.ceil(onSite / 5) * 5));
  });

  test('updates untouched fields idempotently and reverses cleanly on down()', async () => {
    const db = { services: [seedCatalogRow()], system_settings: [] };
    const knex = fakeKnex(db);
    await migration.up(knex);
    expect(db.services[0]).toMatchObject(migration.NEW_CATALOG);
    expect(JSON.parse(db.system_settings[0].value).fields)
      .toEqual(['description', 'default_duration_minutes', 'price_range_max']);

    await migration.up(knex);
    expect(db.system_settings).toHaveLength(1);

    await migration.down(knex);
    expect(db.services[0]).toMatchObject(migration.OLD_CATALOG);
    expect(db.system_settings).toHaveLength(0);
  });

  test('preserves custom admin edits on up() and down()', async () => {
    const row = seedCatalogRow();
    row.price_range_max = 249;
    const db = { services: [row], system_settings: [] };
    const knex = fakeKnex(db);
    await migration.up(knex);
    expect(db.services[0].price_range_max).toBe(249);
    expect(db.services[0].default_duration_minutes).toBe(60);

    db.services[0].description = 'Custom staff description';
    await migration.down(knex);
    expect(db.services[0].description).toBe('Custom staff description');
    expect(db.services[0].default_duration_minutes).toBe(30);
    expect(db.services[0].price_range_max).toBe(249);
  });
});

const SKIP = !process.env.REPAIR_TEST_DATABASE_URL;
jest.setTimeout(30000);
(SKIP ? describe.skip : describe)('20261130031500_fire_ant_catalog_20k_sync on PostgreSQL', () => {
  let database;
  const schema = `fire_ant_cat_${randomUUID().replaceAll('-', '')}`;
  const tables = ['services', 'system_settings'];

  beforeAll(async () => {
    database = knexLib({
      client: 'pg',
      connection: process.env.REPAIR_TEST_DATABASE_URL,
      searchPath: [schema],
      pool: { min: 0, max: 3 },
    });
    await database.raw('CREATE SCHEMA ??', [schema]);
    for (const table of tables) {
      await database.raw('CREATE TABLE ??.?? (LIKE public.?? INCLUDING DEFAULTS INCLUDING GENERATED)', [schema, table, table]);
    }
  });

  afterEach(async () => {
    for (const table of tables) await database.raw('TRUNCATE TABLE ??.?? RESTART IDENTITY', [schema, table]);
  });

  afterAll(async () => {
    await database.raw('DROP SCHEMA ?? CASCADE', [schema]);
    await database.destroy();
  });

  test('up(), idempotency rerun, and down() round-trip cleanly against real PostgreSQL tables', async () => {
    await database('services').insert(seedCatalogRow());

    await database.transaction(async (trx) => migration.up(trx));
    const svcUp = await database('services').where({ service_key: migration.CATALOG_SERVICE_KEY }).first();
    expect(Number(svcUp.price_range_max)).toBe(319);
    expect(svcUp.default_duration_minutes).toBe(60);
    expect(svcUp.description).toBe(migration.NEW_CATALOG.description);

    await database.transaction(async (trx) => migration.up(trx));
    const states = await database('system_settings').where({ key: migration.CATALOG_STATE_KEY });
    expect(states).toHaveLength(1);

    await database.transaction(async (trx) => migration.down(trx));
    const svcDown = await database('services').where({ service_key: migration.CATALOG_SERVICE_KEY }).first();
    expect(Number(svcDown.price_range_max)).toBe(169);
    expect(svcDown.default_duration_minutes).toBe(30);
    expect(svcDown.description).toBe(migration.OLD_CATALOG.description);
    expect(await database('system_settings').where({ key: migration.CATALOG_STATE_KEY })).toHaveLength(0);
  });
});
