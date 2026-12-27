// Migration 20261226235500 on real Postgres. Runs inside a transaction that is always rolled back.
const SKIP = !process.env.DATABASE_URL;
const migration = require('../models/migrations/20261226235500_shrub_checklist_no_tank');

const BACKPACK = 'FlowZone backpack — charged (#1 herbicide-dedicated; #2/#3 non-herbicide)';
const SOIL = 'FlowZone soil injector / root feeder (soil drench visits)';
const live = () => [
  { category: 'Spray', items: [{ item: BACKPACK, kit_key: 'backpack_sprayer', required: true }, { item: 'Fan nozzle (bed broadcast)', required: true }, { item: SOIL, required: false }] },
  { category: 'Granular', items: [{ item: 'Hand spreader', kit_key: 'hand_spreader', required: true }] },
];

describe('shrub checklist wording', () => {
  test('names #2 or #3, drops the root feeder, adds the wand as optional, and settles', () => {
    const after = migration.withoutTank(live());
    expect(after[0].items[0]).toEqual({ item: 'FlowZone backpack #2 or #3, charged (never #1, the weed killer one)', kit_key: 'backpack_sprayer', required: true });
    expect(after[0].items[2]).toEqual({ item: 'FlowZone soil injector kit (soil drench visits)', required: false });
    expect(after[0].items[3]).toEqual({ item: 'Pulmic 16.4 ft wand (high leaves and palm crowns, if it is fitted to the FlowZone)', required: false });
    expect(after[1]).toEqual(live()[1]);
    expect(migration.withoutTank(after)).toBeNull();
  });
  test('leaves a line the office reworded', () => {
    const own = [{ category: 'Tools', items: [{ item: 'Our own words', required: true }] }];
    expect(migration.withoutTank(own)).toBeNull();
    expect(migration.withoutTank(null)).toBeNull();
  });
});

(SKIP ? describe.skip : describe)('shrub checklist (real PG)', () => {
  let db;
  beforeAll(() => { db = require('../models/db'); });
  afterAll(async () => { if (db) await db.destroy(); });

  test('changes the tree & shrub row once, keeps the old one in the audit log, and leaves lawn alone', async () => {
    const rollback = new Error('rollback');
    await expect(db.transaction(async (trx) => {
      const add = async (service_line) => (await trx('equipment_checklists').insert({ service_line, service_type: 'Sample visit', checklist_items: JSON.stringify(live()) }).returning('id'))[0].id;
      const shrub = await add('tree_shrub');
      const lawn = await add('lawn');
      await migration.up(trx);
      await migration.up(trx);
      const items = async (id) => (await trx('equipment_checklists').where({ id }).first()).checklist_items;
      expect(await items(shrub)).toEqual(migration.withoutTank(live()));
      expect(await items(lawn)).toEqual(live());
      const audits = await trx('audit_log').where({ resource_type: 'equipment_checklists', resource_id: String(shrub) }).select('metadata');
      expect(audits).toHaveLength(1);
      expect(audits[0].metadata.before).toEqual(live());
      throw rollback;
    })).rejects.toBe(rollback);
  });
});
