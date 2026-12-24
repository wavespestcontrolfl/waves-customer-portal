// 20261223193000: the stored starting depth for trenching quotes goes from 0.5 ft to 1 ft, with its audit and changelog rows.
const migration = require('../models/migrations/20261223193000_termite_quote_depth_one_foot');
const constants = require('../services/pricing-engine/constants');

function fakeKnex(db) {
  const knex = (table) => {
    let cond = {};
    const match = (r) => Object.entries(cond).every(([k, v]) => r[k] === v);
    const q = {
      where(c) { cond = { ...cond, ...c }; return q; },
      forUpdate() { return q; },
      first: async () => (db[table] || []).find(match),
      update: async (patch) => { db[table] = db[table].map((r) => (match(r) ? { ...r, ...patch } : r)); },
      insert: async (row) => { db[table].push({ id: db[table].length + 1, ...row }); },
      del: async () => { db[table] = db[table].filter((r) => !match(r)); },
    };
    return q;
  };
  knex.fn = { now: () => 'now()' };
  knex.schema = { hasTable: async (t) => Object.prototype.hasOwnProperty.call(db, t) };
  return knex;
}
const seeded = (extra) => ({
  pricing_config: [{ config_key: 'onetime_trenching', data: JSON.stringify({ floor: 600, default_trench_depth_ft: 0.5, baseline_trench_depth_ft: 0.5, ...extra }) }],
  pricing_config_audit: [],
  pricing_changelog: [],
});
const dataOf = (db) => JSON.parse(db.pricing_config[0].data);

test('moves only the starting depth, to the code default, and records it in a category the changelog accepts', async () => {
  const db = seeded();
  await migration.up(fakeKnex(db));
  expect(dataOf(db)).toEqual({ floor: 600, default_trench_depth_ft: constants.SPECIALTY.trenching.defaultTrenchDepthFt, baseline_trench_depth_ft: 0.5 });
  expect(db.pricing_config_audit).toHaveLength(1);
  // pricing_changelog_category_check
  expect(['bug', 'leak', 'rule', 'cost', 'architecture', 'documentation', 'infrastructure']).toContain(db.pricing_changelog[0].category);

  await migration.down(fakeKnex(db));
  expect(dataOf(db).default_trench_depth_ft).toBe(0.5);
  expect([...db.pricing_config_audit, ...db.pricing_changelog]).toEqual([]);
});

test.each([[{ default_trench_depth_ft: 1.5 }], [{ defaultTrenchDepthFt: 0.75 }]])('leaves a depth an admin set alone: %p', async (extra) => {
  const db = seeded(extra);
  const before = dataOf(db);
  await migration.up(fakeKnex(db));
  await migration.down(fakeKnex(db));
  expect(dataOf(db)).toEqual(before);
  expect(db.pricing_config_audit).toEqual([]);
});
