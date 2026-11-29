'use strict';

jest.mock('../services/audit-log', () => ({ recordAuditEvent: jest.fn(async () => {}) }));
const { recordAuditEvent } = require('../services/audit-log');
const { customerCopyViolations } = require('../services/service-report/technician-report-copy');
const mig = require('../models/migrations/20261129063000_fix_stale_scripts_and_pest_baits');

function fakeKnex({ scripts = [], checklists = [] }) {
  const updates = [];
  const knex = (table) => {
    const state = { table, filter: null, inCol: null, inVals: null };
    const matches = (row) => {
      if (state.inCol && !state.inVals.includes(row[state.inCol])) return false;
      if (state.filter) {
        for (const [k, v] of Object.entries(state.filter)) {
          if (row[k] !== v) return false;
        }
      }
      return true;
    };
    const rowsFor = () => (table === 'communication_scripts' ? scripts : checklists);
    const chain = {
      where(cond) { state.filter = { ...(state.filter || {}), ...cond }; return chain; },
      whereIn(col, vals) { state.inCol = col; state.inVals = vals; return chain; },
      forUpdate() { return chain; },
      async update(patch) {
        const hit = rowsFor().filter(matches);
        for (const row of hit) Object.assign(row, patch);
        updates.push({ table, filter: state.filter, patch, count: hit.length });
        return hit.length;
      },
      then(resolve, reject) {
        return Promise.resolve(rowsFor().filter(matches).map((r) => ({ ...r }))).then(resolve, reject);
      },
    };
    return chain;
  };
  knex.schema = { hasTable: async () => true };
  knex.fn = { now: () => 'NOW()' };
  knex.updates = updates;
  return knex;
}

const SEEDED_PEST_CHECKLIST = [
  {
    category: 'Spray Equipment',
    items: [
      { item: 'B&G 1 gal sprayer (interior)', kit_key: 'bg_sprayer', required: true },
      { item: 'FlowZone Typhoon backpack (exterior)', kit_key: 'backpack_sprayer', required: true },
      { item: 'Pin stream nozzle', required: true },
      { item: 'Fan nozzle', required: true },
    ],
  },
  {
    category: 'Baits',
    items: [
      { item: 'Vendetta Plus gel (roach)', required: true },
      { item: 'Advion Ant Gel', required: true },
      { item: 'Advion WDG granular', required: true },
      { item: 'Bait gun', kit_key: 'bait_gun', required: true },
    ],
  },
  {
    category: 'Tools',
    items: [
      { item: 'Webster duster (cobweb sweep)', kit_key: 'cobweb_duster', required: true },
      { item: 'Flashlight', kit_key: 'flashlight', required: true },
      { item: 'Glue boards', required: true },
    ],
  },
];

beforeEach(() => jest.clearAllMocks());

describe('20261129063000_fix_stale_scripts_and_pest_baits', () => {
  test('replacement scripts pass customerCopyViolations with zero violations', () => {
    for (const [scenario, spec] of Object.entries(mig.SCRIPT_UPDATES)) {
      expect(customerCopyViolations(spec.newScript)).toEqual([]);
      expect(spec.newScript).not.toMatch(/safe|20-45|lower tier/i);
      expect(scenario).toBeTruthy();
    }
  });

  test('rewrites exact seeded scripts and pest baits, preserves every kit_key, audits, and is idempotent', async () => {
    const scripts = [
      { id: 's1', scenario: 'explaining_product_safety', script: mig.SCRIPT_UPDATES.explaining_product_safety.oldScript, tone_notes: mig.SCRIPT_UPDATES.explaining_product_safety.oldTone },
      { id: 's2', scenario: 'objection_too_expensive', script: mig.SCRIPT_UPDATES.objection_too_expensive.oldScript, tone_notes: mig.SCRIPT_UPDATES.objection_too_expensive.oldTone },
    ];
    const checklists = [
      { id: 'ec-pest', service_line: 'pest', checklist_items: JSON.stringify(SEEDED_PEST_CHECKLIST) },
      { id: 'ec-lawn', service_line: 'lawn', checklist_items: JSON.stringify([{ category: 'Tools', items: [{ item: 'Soil probe', kit_key: 'soil_probe' }] }]) },
    ];
    const knex = fakeKnex({ scripts, checklists });

    await mig.up(knex);

    expect(scripts[0].script).toBe(mig.SCRIPT_UPDATES.explaining_product_safety.newScript);
    expect(scripts[0].tone_notes).toBe(mig.SCRIPT_UPDATES.explaining_product_safety.newTone);
    expect(scripts[1].script).toBe(mig.SCRIPT_UPDATES.objection_too_expensive.newScript);
    expect(scripts[1].tone_notes).toBe(mig.SCRIPT_UPDATES.objection_too_expensive.newTone);

    const after = JSON.parse(checklists[0].checklist_items);
    const baits = after.find((g) => g.category === 'Baits').items;
    expect(baits).toEqual([
      { item: 'Advion Evolution Cockroach Gel Bait (roach)', required: true },
      { item: 'Advion Ant Bait Gel', required: true },
      { item: 'Advion Insect Granule', required: true },
      { item: 'Bait gun', kit_key: 'bait_gun', required: true },
    ]);
    // Every kit_key across all groups is strictly preserved.
    const kitKeys = after.flatMap((g) => g.items).map((i) => i.kit_key).filter(Boolean);
    expect(kitKeys).toEqual(['bg_sprayer', 'backpack_sprayer', 'bait_gun', 'cobweb_duster', 'flashlight']);

    expect(recordAuditEvent).toHaveBeenCalledTimes(1);
    const auditArg = recordAuditEvent.mock.calls[0][0];
    expect(auditArg.action).toBe('pest_checklist_baits_refresh');
    expect(auditArg.action.length).toBeLessThanOrEqual(96);

    // Re-running is a no-op.
    const updatesBefore = knex.updates.length;
    await mig.up(knex);
    expect(knex.updates.length).toBe(updatesBefore);
    expect(recordAuditEvent).toHaveBeenCalledTimes(1);
  });

  test('preserves admin-edited scripts and pest checklist items, and down() is a documented no-op', async () => {
    const scripts = [
      { id: 's1', scenario: 'explaining_product_safety', script: 'Custom office copy.', tone_notes: 'Custom tone.' },
    ];
    const checklists = [
      { id: 'ec-pest', service_line: 'pest', checklist_items: JSON.stringify([{ category: 'Baits', items: [{ item: 'Custom Gel', required: true }, { item: 'Bait gun', kit_key: 'bait_gun', required: true }] }]) },
    ];
    const knex = fakeKnex({ scripts, checklists });

    await mig.up(knex);
    await mig.down(knex);

    expect(scripts[0].script).toBe('Custom office copy.');
    expect(scripts[0].tone_notes).toBe('Custom tone.');
    expect(knex.updates).toEqual([]);
    expect(recordAuditEvent).not.toHaveBeenCalled();
  });
});
