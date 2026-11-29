'use strict';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

const auditEvents = [];
jest.mock('../services/audit-log', () => ({
  recordAuditEvent: jest.fn(async (evt) => {
    // PostgreSQL audit_log.resource_id is a UUID column; reject non-UUID strings
    // so unit tests catch the exact constraint PostgreSQL enforces.
    if (!UUID_RE.test(String(evt.resource_id || ''))) {
      throw new Error(`invalid input syntax for type uuid: "${evt.resource_id}"`);
    }
    const row = {
      id: uuid(9000 + auditEvents.length + 1),
      action: evt.action,
      resource_type: evt.resource_type,
      resource_id: evt.resource_id,
      metadata: JSON.stringify(evt.metadata),
    };
    auditEvents.push(row);
    if (evt.trx && evt.trx.__tables && evt.trx.__tables.audit_log) {
      evt.trx.__tables.audit_log.push(row);
    }
    return row;
  }),
}));

const migration = require('../models/migrations/20261129010000_refresh_cost_models_and_recipes');
const crosscheckTankMigration = require('../models/migrations/20261126220000_pest_crosscheck_tank_amount');
const quarterlyFollowupMigration = require('../models/migrations/20261129020000_refresh_quarterly_pest_recipe');
const lawnFollowupMigration = require('../models/migrations/20261129030000_refresh_lawn_care_recipe');

function createFakeKnex(initial) {
  const tables = JSON.parse(JSON.stringify(initial));
  const rawCalls = [];
  let seq = 500;

  const matches = (row, cond) => Object.entries(cond || {}).every(([k, v]) => row[k] === v);

  function knex(table) {
    let whereCond = {};
    let whereInSpec = null;

    const filterRows = () => (tables[table] || []).filter((r) => {
      if (!matches(r, whereCond)) return false;
      if (whereInSpec && !whereInSpec.vals.includes(r[whereInSpec.col])) return false;
      return true;
    });

    const q = {
      where(cond) { whereCond = { ...whereCond, ...cond }; return q; },
      whereIn(col, vals) { whereInSpec = { col, vals }; return q; },
      forUpdate() { return q; },
      select() { return q; },
      then(resolve, reject) { return Promise.resolve(filterRows().map((r) => ({ ...r }))).then(resolve, reject); },
      first() { const f = filterRows()[0]; return Promise.resolve(f ? { ...f } : undefined); },
      update(patch) {
        let count = 0;
        for (const r of tables[table] || []) {
          if (matches(r, whereCond) && (!whereInSpec || whereInSpec.vals.includes(r[whereInSpec.col]))) {
            Object.assign(r, patch);
            count += 1;
          }
        }
        return Promise.resolve(count);
      },
      del() {
        const before = (tables[table] || []).length;
        tables[table] = (tables[table] || []).filter((r) => !(
          matches(r, whereCond) && (!whereInSpec || whereInSpec.vals.includes(r[whereInSpec.col]))
        ));
        return Promise.resolve(before - tables[table].length);
      },
      insert(payload) {
        const rows = Array.isArray(payload) ? payload : [payload];
        const inserted = rows.map((item) => {
          const created = { id: item.id || uuid(++seq), ...item };
          tables[table].push(created);
          return { ...created };
        });
        return {
          returning: () => Promise.resolve(inserted),
          then: (resolve) => resolve(inserted),
        };
      },
    };
    return q;
  }

  knex.schema = { hasTable: jest.fn(async (t) => Object.prototype.hasOwnProperty.call(tables, t)) };
  knex.fn = { now: () => '2026-11-29T01:00:00Z' };
  knex.raw = jest.fn(async (sql) => { rawCalls.push(sql); return { rows: [] }; });
  knex.__tables = tables;
  knex.__rawCalls = rawCalls;
  return knex;
}

const ID = {
  tekko: uuid(1),
  taurus: uuid(2),
  temprid: uuid(3),
  cross: uuid(4),
  surf: uuid(5),
  antapex: uuid(6),
  speed: uuid(7),
  med: uuid(8),
  fert24011: uuid(9),
  nutra: uuid(10),
  fert4400: uuid(11),
  stone: uuid(12),
  dim: uuid(13),
  cels: uuid(14),
  custom: uuid(15),
};

function seedState() {
  return {
    pricing_config: [
      {
        config_key: 'pest_service_costs',
        data: JSON.stringify({
          chemicals: {
            taurus_sc: { bottle_price: 95.00, bottle_oz: 78, oz_per_service: 4, cost_per_service: 4.87 },
            crosscheck_plus: { bottle_price: 30.90, bottle_oz: 128, oz_per_service: 4, cost_per_service: 0.97 },
            surfactant: { cost: 0.50 },
          },
          direct_service_cost: 17.51,
          fully_allocated_cost: 29.68,
        }),
      },
    ],
    pricing_config_audit: [],
    audit_log: [],
    products_catalog: [
      { id: ID.tekko, name: 'Tekko Pro IGR', active: true, best_price: 52.97, unit_size_oz: 16, cost_per_unit: 3.3106 },
      { id: ID.taurus, name: 'Taurus SC', active: true, best_price: 95.00, unit_size_oz: 78, cost_per_unit: 1.2179 },
      { id: ID.temprid, name: 'Temprid FX', active: true, best_price: 130.00, unit_size_oz: 32, container_size: '32 fl oz', cost_per_unit: 4.0625 },
      { id: ID.cross, name: 'LESCO Crosscheck Plus', active: true, best_price: 30.90, unit_size_oz: 128 },
      { id: ID.surf, name: 'LESCO 90/10 Nonionic Surfactant', active: true, best_price: 35.00, unit_size_oz: 128 },
      { id: ID.antapex, name: 'Atticus Antapex WSG', active: true, best_price: 102.50, unit_size_oz: 17.64 },
      { id: ID.speed, name: 'SpeedZone Southern', active: true },
      { id: ID.med, name: 'Medallion SC', active: true },
      { id: ID.fert24011, name: 'LESCO 24-0-11 with PolyPlus OPTI', active: true },
      { id: ID.nutra, name: 'LESCO Nutra-TECH T&O Micronutrient Package', active: true },
      { id: ID.fert4400, name: 'LESCO 44-0-0 100% PolyPlus OPTI120 Turfgrass Granular Fertilizer', active: true },
      { id: ID.stone, name: 'LESCO Stonewall 4FL Prodiamine 40.7% Pre-Emergent Liquid Herbicide', active: true },
      { id: ID.dim, name: 'Dimension 2EW Dithiopyr 24% Pre-Emergent Liquid Herbicide', active: true },
      { id: ID.cels, name: 'Celsius WG', active: true },
      { id: ID.custom, name: 'Custom Admin Lawn Product', active: true },
    ],
    service_product_usage: [
      { id: uuid(101), service_type: 'Quarterly Pest Control', product_id: ID.taurus, usage_amount: 1.6, usage_unit: 'fl_oz', usage_per_1000sf: null, is_primary: true, notes: 'Regular pest visit mix (owner 2026-11-19). Taurus SC (0.03%, 1.6 fl oz per 4 gal) is on at most 4 visits a year, so only the Quarterly mapping carries it.' },
      { id: uuid(102), service_type: 'Quarterly Pest Control', product_id: ID.cross, usage_amount: 4, usage_unit: 'fl_oz', usage_per_1000sf: null, is_primary: true, notes: 'Regular pest visit mix (owner 2026-11-19). Taurus SC (0.03%, 1.6 fl oz per 4 gal) is on at most 4 visits a year, so only the Quarterly mapping carries it.' },
      { id: uuid(103), service_type: 'Quarterly Pest Control', product_id: ID.surf, usage_amount: 0.25, usage_unit: 'fl_oz', usage_per_1000sf: null, is_primary: false, notes: 'Regular pest visit mix (owner 2026-11-19). Taurus SC (0.03%, 1.6 fl oz per 4 gal) is on at most 4 visits a year, so only the Quarterly mapping carries it.' },
      { id: uuid(104), service_type: 'Lawn Care', product_id: ID.speed, usage_amount: 1.5, usage_unit: 'oz', usage_per_1000sf: 0.375, is_primary: false, notes: 'Broadleaf weed killer — weather gate >90°F' },
      { id: uuid(105), service_type: 'Lawn Care', product_id: ID.med, usage_amount: 0.5, usage_unit: 'oz', usage_per_1000sf: 0.25, is_primary: false, notes: 'Fungicide FRAC 7 — V2 (Feb) rotation' },
    ],
  };
}

describe('20261129010000_refresh_cost_models_and_recipes migration', () => {
  beforeEach(() => { auditEvents.length = 0; });

  test('all audit_log.action strings fit varchar(96)', () => {
    for (const step of Object.values(migration.STEPS)) {
      expect(migration.actionFor(step).length).toBeLessThanOrEqual(96);
      expect(migration.rollbackActionFor(step).length).toBeLessThanOrEqual(96);
    }
  });

  test('up() updates pest_service_costs, catalog rows, and usage recipes with UUID audit resource_ids; is idempotent; down() restores cleanly', async () => {
    const knex = createFakeKnex(seedState());
    const initialSnapshot = JSON.parse(JSON.stringify(knex.__tables));

    await migration.up(knex);

    // Every audit_log event uses a valid UUID for resource_id
    expect(knex.__tables.audit_log.length).toBeGreaterThanOrEqual(3);
    for (const evt of knex.__tables.audit_log) {
      expect(evt.resource_id).toMatch(UUID_RE);
    }

    // 1. pest_service_costs updated
    const pestCost = JSON.parse(knex.__tables.pricing_config[0].data);
    expect(pestCost.chemicals.taurus_sc).toEqual({ bottle_price: 86.63, bottle_oz: 78, oz_per_service: 4, cost_per_service: 4.44 });
    expect(pestCost.direct_service_cost).toBe(17.08);
    expect(pestCost.fully_allocated_cost).toBe(29.25);
    expect(knex.__tables.pricing_config_audit).toHaveLength(1);

    // 2. products_catalog: Temprid FX bottle size updated; Taurus SC & Tekko Pro best_price untouched (vendor_pricing owns them)
    const tekko = knex.__tables.products_catalog.find((p) => p.id === ID.tekko);
    const taurus = knex.__tables.products_catalog.find((p) => p.id === ID.taurus);
    const temprid = knex.__tables.products_catalog.find((p) => p.id === ID.temprid);
    expect(tekko.best_price).toBe(52.97);
    expect(taurus.best_price).toBe(95.00);
    expect(temprid.unit_size_oz).toBe(13.52);
    expect(temprid.container_size).toBe('400 mL (13.52 fl oz)');

    // 3. service_product_usage locked and updated
    expect(knex.__rawCalls).toContain('LOCK TABLE service_product_usage IN SHARE ROW EXCLUSIVE MODE');
    const qPest = knex.__tables.service_product_usage.filter((r) => r.service_type === 'Quarterly Pest Control');
    const lawn = knex.__tables.service_product_usage.filter((r) => r.service_type === 'Lawn Care');
    expect(qPest).toHaveLength(4);
    expect(qPest.find((r) => r.product_id === ID.taurus).usage_amount).toBe(4);
    expect(qPest.find((r) => r.product_id === ID.antapex).usage_amount).toBe(10);
    expect(lawn).toHaveLength(6);
    expect(lawn.some((r) => r.product_id === ID.fert24011)).toBe(true);

    // Idempotency: second up() writes zero additional audit rows
    const auditCountAfterFirstUp = knex.__tables.audit_log.length;
    await migration.up(knex);
    expect(knex.__tables.audit_log.length).toBe(auditCountAfterFirstUp);
    expect(knex.__tables.pricing_config_audit).toHaveLength(1);

    // down() restores original state (all rollback audit resource_ids are valid UUIDs)
    await migration.down(knex);
    for (const evt of knex.__tables.audit_log) {
      expect(evt.resource_id).toMatch(UUID_RE);
    }
    expect(JSON.parse(knex.__tables.pricing_config[0].data)).toEqual(JSON.parse(initialSnapshot.pricing_config[0].data));
    expect(knex.__tables.products_catalog.find((p) => p.id === ID.tekko).best_price).toBe(52.97);
    expect(knex.__tables.products_catalog.find((p) => p.id === ID.taurus).best_price).toBe(95.00);
    expect(knex.__tables.products_catalog.find((p) => p.id === ID.temprid).unit_size_oz).toBe(32);
    expect(knex.__tables.service_product_usage.filter((r) => r.service_type === 'Quarterly Pest Control')).toHaveLength(3);
    expect(knex.__tables.service_product_usage.filter((r) => r.service_type === 'Lawn Care')).toHaveLength(2);
  });

  test('up() skips admin-edited notes and custom Lawn Care recipes without overwriting or deleting them', async () => {
    const state = seedState();
    // Admin edited a note on Quarterly Pest Control (e.g. [usage:once_per_package])
    state.service_product_usage[0].notes = 'Admin custom note [usage:once_per_package]';
    // Admin added a custom product alongside SpeedZone Southern in Lawn Care
    state.service_product_usage.push({
      id: uuid(106),
      service_type: 'Lawn Care',
      product_id: ID.custom,
      usage_amount: 2,
      usage_unit: 'oz',
      usage_per_1000sf: 0.5,
      is_primary: true,
      notes: 'custom admin addition',
    });
    const knex = createFakeKnex(state);
    await migration.up(knex);
    const qPest = knex.__tables.service_product_usage.filter((r) => r.service_type === 'Quarterly Pest Control');
    expect(qPest).toHaveLength(3);
    expect(qPest[0].notes).toBe('Admin custom note [usage:once_per_package]');
    const lawn = knex.__tables.service_product_usage.filter((r) => r.service_type === 'Lawn Care');
    expect(lawn).toHaveLength(3);
    expect(lawn.some((r) => r.product_id === ID.custom)).toBe(true);
  });
});

describe('20261129020000_refresh_quarterly_pest_recipe follow-up migration', () => {
  beforeEach(() => { auditEvents.length = 0; });

  test('audit_log.action strings fit varchar(96)', () => {
    expect(quarterlyFollowupMigration.ACTION.length).toBeLessThanOrEqual(96);
    expect(quarterlyFollowupMigration.ROLLBACK_ACTION.length).toBeLessThanOrEqual(96);
  });

  test('runs sequentially after 20261126220000 + 20261129010000, preserves 2.5 fl oz Crosscheck, is idempotent, and down() restores cleanly', async () => {
    const knex = createFakeKnex(seedState());

    // Step 1: 20261126220000 lowers Quarterly Crosscheck from 4 -> 2.5 fl_oz (live production state)
    await crosscheckTankMigration.up(knex);
    const afterTank = knex.__tables.service_product_usage.filter((r) => r.service_type === 'Quarterly Pest Control');
    expect(afterTank.find((r) => r.product_id === ID.cross).usage_amount).toBe(2.5);

    // Step 2: frozen 20261129010000 skips Quarterly Pest Control because Crosscheck is 2.5
    await migration.up(knex);
    const afterFrozen = knex.__tables.service_product_usage.filter((r) => r.service_type === 'Quarterly Pest Control');
    expect(afterFrozen).toHaveLength(3);
    expect(afterFrozen.find((r) => r.product_id === ID.taurus).usage_amount).toBe(1.6);

    // Step 3: follow-up 20261129020000 matches the post-20261126220000 2.5 fl_oz recipe,
    // upgrades Taurus to 4 fl_oz, adds Antapex 10 g, and preserves Crosscheck 2.5 fl_oz
    await quarterlyFollowupMigration.up(knex);
    const afterFollowup = knex.__tables.service_product_usage.filter((r) => r.service_type === 'Quarterly Pest Control');
    expect(afterFollowup).toHaveLength(4);
    expect(afterFollowup.find((r) => r.product_id === ID.taurus).usage_amount).toBe(4);
    expect(afterFollowup.find((r) => r.product_id === ID.cross).usage_amount).toBe(2.5);
    expect(afterFollowup.find((r) => r.product_id === ID.antapex).usage_amount).toBe(10);
    expect(afterFollowup.find((r) => r.product_id === ID.surf).usage_amount).toBe(0.25);

    // Idempotent second run writes no new audit events
    const auditBeforeSecond = knex.__tables.audit_log.length;
    await quarterlyFollowupMigration.up(knex);
    expect(knex.__tables.audit_log.length).toBe(auditBeforeSecond);

    // Lossless down() restores the exact post-20261126220000 3-row recipe
    await quarterlyFollowupMigration.down(knex);
    const afterDown = knex.__tables.service_product_usage.filter((r) => r.service_type === 'Quarterly Pest Control');
    expect(afterDown).toHaveLength(3);
    expect(afterDown.find((r) => r.product_id === ID.taurus).usage_amount).toBe(1.6);
    expect(afterDown.find((r) => r.product_id === ID.cross).usage_amount).toBe(2.5);
    for (const evt of knex.__tables.audit_log) {
      expect(evt.resource_id).toMatch(UUID_RE);
    }
  });

  test('also corrects Crosscheck from 4 -> 2.5 fl_oz if 20261129010000 already ran on a 4 fl_oz database', async () => {
    const knex = createFakeKnex(seedState());
    await migration.up(knex);
    expect(knex.__tables.service_product_usage.find((r) => r.service_type === 'Quarterly Pest Control' && r.product_id === ID.cross).usage_amount).toBe(4);

    await quarterlyFollowupMigration.up(knex);
    const rows = knex.__tables.service_product_usage.filter((r) => r.service_type === 'Quarterly Pest Control');
    expect(rows).toHaveLength(4);
    expect(rows.find((r) => r.product_id === ID.cross).usage_amount).toBe(2.5);
  });
});

describe('20261129030000_refresh_lawn_care_recipe follow-up migration', () => {
  beforeEach(() => { auditEvents.length = 0; });

  test('audit_log.action strings fit varchar(96)', () => {
    expect(lawnFollowupMigration.ACTION.length).toBeLessThanOrEqual(96);
    expect(lawnFollowupMigration.ROLLBACK_ACTION.length).toBeLessThanOrEqual(96);
  });

  test('handles post-20260802000002 SpeedZone >85°F note, is idempotent, and down() restores cleanly', async () => {
    const state = seedState();
    // Simulate 20260802000002_speedzone_heat_gate_to_label_limit.js having already updated >90°F -> >85°F
    const speedRow = state.service_product_usage.find((r) => r.product_id === ID.speed);
    speedRow.notes = 'Broadleaf weed killer — weather gate >85°F';
    const knex = createFakeKnex(state);

    // Frozen 20261129010000 skips Lawn Care because SpeedZone carries >85°F
    await migration.up(knex);
    expect(knex.__tables.service_product_usage.filter((r) => r.service_type === 'Lawn Care')).toHaveLength(2);

    // Follow-up 20261129030000 recognizes >85°F and refreshes Lawn Care to V13 (6 rows)
    await lawnFollowupMigration.up(knex);
    const afterUp = knex.__tables.service_product_usage.filter((r) => r.service_type === 'Lawn Care');
    expect(afterUp).toHaveLength(6);
    expect(afterUp.some((r) => r.product_id === ID.fert24011)).toBe(true);

    // Idempotent second run writes no new audit rows
    const auditCount = knex.__tables.audit_log.length;
    await lawnFollowupMigration.up(knex);
    expect(knex.__tables.audit_log.length).toBe(auditCount);

    // Lossless down() restores the exact >85°F SpeedZone + Medallion rows with UUID resource_ids
    await lawnFollowupMigration.down(knex);
    const afterDown = knex.__tables.service_product_usage.filter((r) => r.service_type === 'Lawn Care');
    expect(afterDown).toHaveLength(2);
    expect(afterDown.find((r) => r.product_id === ID.speed).notes).toBe('Broadleaf weed killer — weather gate >85°F');
    for (const evt of knex.__tables.audit_log) {
      expect(evt.resource_id).toMatch(UUID_RE);
    }
  });

  test('skips Lawn Care when an admin edited a note or added a custom product', async () => {
    const state = seedState();
    state.service_product_usage.find((r) => r.product_id === ID.speed).notes = 'Admin custom note';
    const knex = createFakeKnex(state);
    await lawnFollowupMigration.up(knex);
    const lawn = knex.__tables.service_product_usage.filter((r) => r.service_type === 'Lawn Care');
    expect(lawn).toHaveLength(2);
    expect(lawn.find((r) => r.product_id === ID.speed).notes).toBe('Admin custom note');
  });
});
