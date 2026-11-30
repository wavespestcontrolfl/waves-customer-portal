/**
 * 20261130030000 — Fire Ant Yard Treatment (`area_addon_fire_ant_yard`): extend live area tiers
 * from [3000, 5000, 8000] to [3000, 5000, 8000, 12000, 16000, 20000].
 *
 * Includes both unit fake-knex tests and real PostgreSQL throwaway-schema verification
 * (auto-discovered via REPAIR_TEST_DATABASE_URL by .github/workflows/tests.yml).
 */
const { randomUUID } = require('crypto');
const knexLib = require('knex');

const migration = require('../models/migrations/20261130030000_fire_ant_area_addon_tiers_20k');
const seed = require('../models/migrations/20261010110000_area_addon_pricing_config');
const arenaMove = require('../models/migrations/20261120201500_arena_spot_material_per_1000');
const { areaAddOnPricingDefaults } = require('../services/pricing-engine/constants');

function fakeKnex(db) {
  const knex = (table) => {
    const rows = () => (db[table] = db[table] || []);
    const filters = [];
    let order = null;
    const matches = (r) => filters.every((f) => f(r));
    const q = {
      where(cond) { filters.push((r) => Object.entries(cond).every(([k, v]) => r[k] === v)); return q; },
      forUpdate() { return q; },
      orderBy(col, dir) { order = { col, dir }; return q; },
      async select() {
        let found = rows().filter(matches);
        if (order) found = [...found].sort((a, b) => (order.dir === 'desc' ? b[order.col] - a[order.col] : a[order.col] - b[order.col]));
        return found.map((r) => ({ ...r }));
      },
      async first() {
        const found = await q.select();
        return found[0] || null;
      },
      async update(patch) { let n = 0; for (const r of rows()) if (matches(r)) { Object.assign(r, patch); n++; } return n; },
      async insert(row) { rows().push({ id: rows().length + 1, ...row }); return [row]; },
      async del() { const keep = rows().filter((r) => !matches(r)); const n = rows().length - keep.length; db[table] = keep; return n; },
    };
    return q;
  };
  knex.schema = { hasTable: async (t) => ['pricing_config', 'pricing_config_audit', 'pricing_changelog'].includes(t) };
  knex.fn = { now: () => 'NOW' };
  return knex;
}

const copy = (value) => JSON.parse(JSON.stringify(value));
const seededAfterArena = () => ({
  ...copy(seed.SEED),
  items: {
    ...copy(seed.SEED).items,
    lawn_insect_spot: { ...copy(seed.SEED).items.lawn_insect_spot, materialPer1000: arenaMove.NEW_MATERIAL },
  },
});
const withFireAntTiers = (data, tiers) => ({
  ...data,
  items: { ...data.items, fire_ant_yard: { ...data.items.fire_ant_yard, tiers } },
});
const freshDb = (data = seededAfterArena()) => ({
  pricing_config: [{ config_key: 'area_addon_pricing', category: 'one_time', data: JSON.stringify(data) }],
  pricing_config_audit: [],
  pricing_changelog: [],
});
const stored = (db) => JSON.parse(db.pricing_config[0].data);

describe('20261130030000 fire_ant_yard tiers 20k (no database)', () => {
  test('NEW_TIERS equals code default and OLD_TIERS equals 20261010110000 seed', () => {
    expect(migration.NEW_TIERS).toEqual(areaAddOnPricingDefaults().items.fire_ant_yard.tiers);
    expect(migration.NEW_TIERS).toEqual([3000, 5000, 8000, 12000, 16000, 20000]);
    expect(migration.OLD_TIERS).toEqual(seed.SEED.items.fire_ant_yard.tiers);
  });

  test('moves untouched [3000, 5000, 8000] to 20k tiers, records audit + changelog once, and is idempotent', async () => {
    const db = freshDb();
    const knex = fakeKnex(db);
    await migration.up(knex);

    expect(stored(db)).toEqual(withFireAntTiers(seededAfterArena(), [3000, 5000, 8000, 12000, 16000, 20000]));
    expect(db.pricing_config_audit.map((a) => [a.config_key, a.changed_by])).toEqual([
      ['area_addon_pricing', 'migration:20261130030000'],
    ]);
    expect(db.pricing_changelog).toHaveLength(1);
    expect(db.pricing_changelog[0]).toMatchObject({ category: 'rule', version_to: 'v4.9' });

    await migration.up(knex);
    expect(db.pricing_config_audit).toHaveLength(1);
    expect(db.pricing_changelog).toHaveLength(1);
  });

  test('preserves custom admin tiers and reverses cleanly on down() unless a later admin edit touched fire_ant_yard.tiers', async () => {
    const edited = freshDb(withFireAntTiers(seededAfterArena(), [3000, 6000, 10000]));
    await migration.up(fakeKnex(edited));
    expect(stored(edited).items.fire_ant_yard.tiers).toEqual([3000, 6000, 10000]);
    expect(edited.pricing_config_audit).toHaveLength(0);

    const db = freshDb();
    const knex = fakeKnex(db);
    await migration.up(knex);
    await migration.down(knex);
    expect(stored(db)).toEqual(seededAfterArena());
    expect(db.pricing_changelog).toHaveLength(0);
    expect(db.pricing_config_audit.map((a) => a.changed_by)).toEqual([
      'migration:20261130030000',
      'migration:20261130030000:down',
    ]);

    const adminTouched = freshDb();
    await migration.up(fakeKnex(adminTouched));
    const prev = stored(adminTouched);
    const custom = withFireAntTiers(prev, [3000, 5000, 10000]);
    adminTouched.pricing_config[0].data = JSON.stringify(custom);
    adminTouched.pricing_config_audit.push({
      id: 99,
      config_key: 'area_addon_pricing',
      old_value: JSON.stringify(prev),
      new_value: JSON.stringify(custom),
      changed_by: 'admin',
    });
    const back = withFireAntTiers(custom, [3000, 5000, 8000, 12000, 16000, 20000]);
    adminTouched.pricing_config[0].data = JSON.stringify(back);
    adminTouched.pricing_config_audit.push({
      id: 100,
      config_key: 'area_addon_pricing',
      old_value: JSON.stringify(custom),
      new_value: JSON.stringify(back),
      changed_by: 'admin',
    });
    await migration.down(fakeKnex(adminTouched));
    expect(stored(adminTouched).items.fire_ant_yard.tiers).toEqual([3000, 5000, 8000, 12000, 16000, 20000]);
  });
});

const SKIP = !process.env.REPAIR_TEST_DATABASE_URL;
jest.setTimeout(30000);
(SKIP ? describe.skip : describe)('20261130030000_fire_ant_area_addon_tiers_20k on PostgreSQL', () => {
  let database;
  const schema = `fire_ant_tiers_${randomUUID().replaceAll('-', '')}`;
  const tables = ['pricing_config', 'pricing_config_audit', 'pricing_changelog'];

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
    const initial = seededAfterArena();
    await database('pricing_config').insert({
      config_key: 'area_addon_pricing',
      name: 'Area Add-On Treatment Pricing',
      category: 'one_time',
      sort_order: 40,
      data: JSON.stringify(initial),
    });

    await database.transaction(async (trx) => migration.up(trx));
    const afterUp = await database('pricing_config').where({ config_key: 'area_addon_pricing' }).first();
    const parsedUp = typeof afterUp.data === 'string' ? JSON.parse(afterUp.data) : afterUp.data;
    expect(parsedUp.items.fire_ant_yard.tiers).toEqual([3000, 5000, 8000, 12000, 16000, 20000]);
    expect(await database('pricing_config_audit').select('changed_by')).toEqual([
      { changed_by: migration.MIGRATION_TAG },
    ]);
    expect(await database('pricing_changelog').where(migration.CHANGELOG_IDENTITY)).toHaveLength(1);

    await database.transaction(async (trx) => migration.up(trx));
    expect(await database('pricing_config_audit').select('changed_by')).toHaveLength(1);

    await database.transaction(async (trx) => migration.down(trx));
    const afterDown = await database('pricing_config').where({ config_key: 'area_addon_pricing' }).first();
    const parsedDown = typeof afterDown.data === 'string' ? JSON.parse(afterDown.data) : afterDown.data;
    expect(parsedDown.items.fire_ant_yard.tiers).toEqual([3000, 5000, 8000]);
    expect(await database('pricing_changelog').where(migration.CHANGELOG_IDENTITY)).toHaveLength(0);
    expect(await database('pricing_config_audit').orderBy('id', 'asc').select('changed_by')).toEqual([
      { changed_by: migration.MIGRATION_TAG },
      { changed_by: `${migration.MIGRATION_TAG}:down` },
    ]);
  });
});
