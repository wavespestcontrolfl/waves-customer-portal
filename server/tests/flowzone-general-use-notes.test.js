'use strict';

jest.mock('../services/audit-log', () => ({
  recordAuditEvent: jest.fn(async ({ actor_type, action, resource_type, resource_id, metadata, trx }) => {
    if (trx?.tables?.audit_log) {
      trx.tables.audit_log.push({
        id: `audit-${trx.tables.audit_log.length + 1}`,
        actor_type,
        action,
        resource_type,
        resource_id,
        metadata,
        created_at: new Date(Date.now() + trx.tables.audit_log.length).toISOString(),
      });
    }
  }),
}));

const mig = require('../models/migrations/20261203220000_flowzone_general_use_notes');

function makeFakeKnex(initial) {
  const tables = JSON.parse(JSON.stringify(initial));

  function matches(row, filters) {
    return filters.every((f) => {
      if (f.type === 'eq') return Object.entries(f.obj).every(([k, v]) => (v == null ? row[k] == null : String(row[k]) === String(v)));
      if (f.type === 'like') {
        const re = new RegExp(`^${String(f.val).replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/%/g, '.*')}$`);
        return re.test(String(row[f.col] || ''));
      }
      return true;
    });
  }

  function builder(table) {
    const filters = [];
    let orderDesc = false;
    const b = {
      where(a, op, v) {
        if (typeof a === 'object') filters.push({ type: 'eq', obj: a });
        else if (arguments.length === 2) filters.push({ type: 'eq', obj: { [a]: op } });
        else if (op === 'like') filters.push({ type: 'like', col: a, val: v });
        return b;
      },
      orderBy(_col, dir) { orderDesc = String(dir || '').toLowerCase() === 'desc'; return b; },
      forUpdate() { return b; },
      first() {
        const list = (tables[table] || []).filter((r) => matches(r, filters));
        if (orderDesc) list.reverse();
        return Promise.resolve(list[0] ? JSON.parse(JSON.stringify(list[0])) : undefined);
      },
      then(resolve, reject) {
        const list = (tables[table] || []).filter((r) => matches(r, filters));
        if (orderDesc) list.reverse();
        return Promise.resolve(list.map((r) => JSON.parse(JSON.stringify(r)))).then(resolve, reject);
      },
      update(patch) {
        const hit = (tables[table] || []).filter((r) => matches(r, filters));
        hit.forEach((r) => Object.assign(r, patch));
        return Promise.resolve(hit.length);
      },
    };
    return b;
  }

  const knex = (table) => builder(table);
  knex.schema = { hasTable: async (t) => Object.prototype.hasOwnProperty.call(tables, t) };
  knex.fn = { now: () => '2026-12-03T22:00:00Z' };
  knex.tables = tables;
  return knex;
}

describe('20261203220000_flowzone_general_use_notes', () => {
  const C = mig._CONSTANTS;

  test('keeps #1 dedicated to turf herbicides, marks #2/#3 general-use non-herbicide, preserves custom notes, and reverts cleanly', async () => {
    for (const step of ['note', 'down']) {
      expect(`${C.ACTION_PREFIX}:${step}`.length).toBeLessThanOrEqual(96);
    }
    const knex = makeFakeKnex({
      equipment_systems: [
        { id: 'fz1', name: C.NOTE_UPDATES[0].name, active: true, notes: C.NOTE_UPDATES[0].oldNote },
        { id: 'fz2', name: C.NOTE_UPDATES[1].name, active: true, notes: C.NOTE_UPDATES[1].oldNote },
        { id: 'fz3', name: C.NOTE_UPDATES[2].name, active: true, notes: 'Owner custom note on #3' },
      ],
      audit_log: [],
    });

    await mig.up(knex);
    expect(knex.tables.equipment_systems.find((r) => r.id === 'fz1').notes).toMatch(/Dedicated turf herbicide.*Celsius, Blindside, and Certainty/i);
    expect(knex.tables.equipment_systems.find((r) => r.id === 'fz2').notes).toMatch(/General-use 4-gal non-herbicide backpack.*Triple-rinse on site/i);
    expect(knex.tables.equipment_systems.find((r) => r.id === 'fz3').notes).toBe('Owner custom note on #3');

    // Idempotent second run.
    const snap = JSON.stringify(knex.tables.equipment_systems);
    await mig.up(knex);
    expect(JSON.stringify(knex.tables.equipment_systems)).toBe(snap);

    // Owner edits fz2 after migration; down() restores untouched fz1 and leaves owner-edited fz2 and fz3 intact.
    knex.tables.equipment_systems.find((r) => r.id === 'fz2').notes = 'Owner updated #2';
    await mig.down(knex);
    expect(knex.tables.equipment_systems.find((r) => r.id === 'fz1').notes).toBe(C.NOTE_UPDATES[0].oldNote);
    expect(knex.tables.equipment_systems.find((r) => r.id === 'fz2').notes).toBe('Owner updated #2');
    expect(knex.tables.equipment_systems.find((r) => r.id === 'fz3').notes).toBe('Owner custom note on #3');
  });

  test('fails closed without mutating equipment_systems when audit_log table is absent', async () => {
    const knex = makeFakeKnex({
      equipment_systems: [{ id: 'fz2', name: C.NOTE_UPDATES[1].name, active: true, notes: C.NOTE_UPDATES[1].oldNote }],
    });
    await expect(mig.up(knex)).rejects.toThrow(/audit_log table is required/i);
    expect(knex.tables.equipment_systems[0].notes).toBe(C.NOTE_UPDATES[1].oldNote);
  });
});
