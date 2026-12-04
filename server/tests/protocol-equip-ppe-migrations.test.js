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

const equipMig = require('../models/migrations/20261203210000_equipment_systems_backpacks_mist_blower');

function makeFakeKnex(initial) {
  const tables = JSON.parse(JSON.stringify(initial));
  let seq = 0;

  function matches(row, filters) {
    return filters.every((f) => {
      if (f.type === 'eq') return Object.entries(f.obj).every(([k, v]) => (v == null ? row[k] == null : String(row[k]) === String(v)));
      if (f.type === 'null') return row[f.col] == null;
      if (f.type === 'ilike') {
        const re = new RegExp(`^${String(f.val).replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/%/g, '.*')}$`, 'i');
        return re.test(String(row[f.col] || ''));
      }
      if (f.type === 'like') {
        const re = new RegExp(`^${String(f.val).replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/%/g, '.*')}$`);
        return re.test(String(row[f.col] || ''));
      }
      if (f.type === 'notEq') return String(row[f.col] || '') !== String(f.val);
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
      whereNot(col, val) { filters.push({ type: 'notEq', col, val }); return b; },
      whereNull(col) { filters.push({ type: 'null', col }); return b; },
      whereILike(col, val) { filters.push({ type: 'ilike', col, val }); return b; },
      orderBy(_col, dir) { orderDesc = String(dir || '').toLowerCase() === 'desc'; return b; },
      forUpdate() { return b; },
      first(cols) {
        if (cols) {
          const requested = Array.isArray(cols) ? cols : Array.from(arguments);
          const allowed = tables._cols?.[table];
          if (allowed) {
            const bad = requested.find((c) => !allowed.includes(c));
            if (bad) return Promise.reject(new Error(`column "${bad}" does not exist on ${table}`));
          }
        }
        const list = (tables[table] || []).filter((r) => matches(r, filters));
        if (orderDesc) list.reverse();
        return Promise.resolve(list[0] ? JSON.parse(JSON.stringify(list[0])) : undefined);
      },
      then(resolve, reject) {
        const list = (tables[table] || []).filter((r) => matches(r, filters));
        if (orderDesc) list.reverse();
        return Promise.resolve(list.map((r) => JSON.parse(JSON.stringify(r)))).then(resolve, reject);
      },
      insert(input) {
        const made = (Array.isArray(input) ? input : [input]).map((row) => {
          seq += 1;
          const next = { id: `00000000-0000-4000-8000-${String(seq).padStart(12, '0')}`, ...row };
          tables[table].push(next);
          return next;
        });
        const p = Promise.resolve(made.map((r) => ({ id: r.id })));
        p.returning = (col) => Promise.resolve(col === '*' ? made.map((r) => JSON.parse(JSON.stringify(r))) : made.map((r) => ({ id: r.id })));
        return p;
      },
      update(patch) {
        const hit = (tables[table] || []).filter((r) => matches(r, filters));
        hit.forEach((r) => Object.assign(r, patch));
        const p = Promise.resolve(hit.length);
        p.returning = () => Promise.resolve(hit.map((r) => ({ id: r.id })));
        return p;
      },
      del() {
        const before = tables[table].length;
        tables[table] = tables[table].filter((r) => !matches(r, filters));
        return Promise.resolve(before - tables[table].length);
      },
    };
    return b;
  }

  const knex = (table) => builder(table);
  knex.schema = {
    hasTable: async (t) => Object.prototype.hasOwnProperty.call(tables, t),
    hasColumn: async (t, col) => Object.prototype.hasOwnProperty.call(tables, t) && (tables._cols?.[t]?.includes(col) ?? true),
  };
  knex.fn = { now: () => '2026-12-03T21:00:00Z' };
  knex.tables = tables;
  return knex;
}

describe('20261203210000_equipment_systems_backpacks_mist_blower', () => {
  const C = equipMig._CONSTANTS;

  test('audit actions fit varchar(96) and Invatech stays calibration-free', () => {
    for (const step of ['fz1_note', 'reactivate_fz2', 'create_fz2', 'create_fz3', 'create_invatech', 'seed_cal', 'down']) {
      expect(`${C.ACTION_PREFIX}:${step}`.length).toBeLessThanOrEqual(96);
    }
    expect(C.FLOWZONE_OWNER_ESTIMATE).toMatchObject({
      technician_id: null,
      carrier_gal_per_1000: 2.0,
      calibration_status: 'owner_estimate',
      expires_at: null,
    });
  });

  test('reactivates FlowZone #2, creates FlowZone #3 and Invatech, seeds shared 2.0 owner_estimate on #2/#3 only, is idempotent, and down() reverts cleanly', async () => {
    const knex = makeFakeKnex({
      equipment: [
        { id: 'eq-2', asset_tag: 'SPRAY-002', name: 'FlowZone Typhoon 3.0 Backpack Sprayer #2' },
        { id: 'eq-3', asset_tag: 'SPRAY-003', name: 'FlowZone Typhoon 3.0 Backpack Sprayer #3' },
        { id: 'eq-inv', asset_tag: null, name: 'Invatech Italia Mister Duster backpack mist sprayer (2-cycle)' },
      ],
      equipment_systems: [
        { id: 'sys-1', name: C.FZ1_NAME, system_type: 'backpack', tank_capacity_gal: 4.0, active: true, notes: C.FZ1_OLD_NOTE, primary_equipment_id: 'eq-1' },
        { id: 'sys-2', name: C.FZ2_NAME, system_type: 'backpack', tank_capacity_gal: 4.0, active: false, notes: C.FZ2_OLD_NOTE, primary_equipment_id: null },
      ],
      equipment_calibrations: [],
      scheduled_services: [],
      audit_log: [],
    });

    await equipMig.up(knex);

    const fz1 = knex.tables.equipment_systems.find((r) => r.id === 'sys-1');
    const fz2 = knex.tables.equipment_systems.find((r) => r.id === 'sys-2');
    const fz3 = knex.tables.equipment_systems.find((r) => r.name === C.FZ3_NAME);
    const inv = knex.tables.equipment_systems.find((r) => r.name === C.INVATECH_NAME);

    expect(fz1.notes).toBe(C.FZ1_NEW_NOTE);
    expect(fz2).toMatchObject({ active: true, notes: C.FZ2_NEW_NOTE, primary_equipment_id: 'eq-2' });
    expect(fz3).toMatchObject({ active: true, system_type: 'backpack', tank_capacity_gal: 4.0, primary_equipment_id: 'eq-3' });
    expect(inv).toMatchObject({ active: true, system_type: 'mist_blower', default_application_type: 'barrier', tank_capacity_gal: 3.7, primary_equipment_id: 'eq-inv' });

    // Shared 2.0 owner_estimate calibrations seeded on #2 and #3 ONLY; zero calibration on Invatech.
    expect(knex.tables.equipment_calibrations).toHaveLength(2);
    expect(knex.tables.equipment_calibrations.map((c) => c.equipment_system_id).sort()).toEqual([fz2.id, fz3.id].sort());
    expect(knex.tables.equipment_calibrations.every((c) => c.technician_id === null && c.carrier_gal_per_1000 === 2.0 && c.calibration_status === 'owner_estimate' && c.expires_at === null)).toBe(true);
    expect(knex.tables.equipment_calibrations.some((c) => c.equipment_system_id === inv.id)).toBe(false);

    // Second run is a clean no-op.
    const snap = JSON.stringify({ sys: knex.tables.equipment_systems, cal: knex.tables.equipment_calibrations });
    await equipMig.up(knex);
    expect(JSON.stringify({ sys: knex.tables.equipment_systems, cal: knex.tables.equipment_calibrations })).toBe(snap);

    // down() cleanly restores pre-migration state, including clearing a migration-linked primary_equipment_id.
    await equipMig.down(knex);
    expect(knex.tables.equipment_systems.find((r) => r.id === 'sys-1').notes).toBe(C.FZ1_OLD_NOTE);
    expect(knex.tables.equipment_systems.find((r) => r.id === 'sys-2')).toMatchObject({ active: false, notes: C.FZ2_OLD_NOTE, primary_equipment_id: null });
    expect(knex.tables.equipment_systems.find((r) => r.name === C.FZ3_NAME)).toBeUndefined();
    expect(knex.tables.equipment_systems.find((r) => r.name === C.INVATECH_NAME)).toBeUndefined();
    expect(knex.tables.equipment_calibrations).toHaveLength(0);
  });

  test('preserves custom owner notes on FlowZone #2 and preserves created rigs when technician calibrations exist on rollback', async () => {
    const knex = makeFakeKnex({
      equipment: [
        { id: 'eq-2', asset_tag: 'SPRAY-002', name: 'FlowZone Typhoon 3.0 Backpack Sprayer #2' },
        { id: 'eq-3', asset_tag: 'SPRAY-003', name: 'FlowZone Typhoon 3.0 Backpack Sprayer #3' },
      ],
      equipment_systems: [
        { id: 'sys-2', name: C.FZ2_NAME, system_type: 'backpack', tank_capacity_gal: 4.0, active: false, notes: 'Owner custom rinse instructions', primary_equipment_id: 'eq-existing' },
      ],
      equipment_calibrations: [],
      scheduled_services: [],
      audit_log: [],
    });

    await equipMig.up(knex);
    const fz2 = knex.tables.equipment_systems.find((r) => r.id === 'sys-2');
    const fz3 = knex.tables.equipment_systems.find((r) => r.name === C.FZ3_NAME);
    const inv = knex.tables.equipment_systems.find((r) => r.name === C.INVATECH_NAME);

    // Custom notes and pre-existing primary_equipment_id stay untouched.
    expect(fz2).toMatchObject({ active: true, notes: 'Owner custom rinse instructions', primary_equipment_id: 'eq-existing' });

    // Technician records a real field calibration on FlowZone #3 and Invatech before any visit references them.
    knex.tables.equipment_calibrations.push(
      { id: 'cal-field-3', equipment_system_id: fz3.id, technician_id: 'tech-1', carrier_gal_per_1000: 1.8, calibration_status: 'field_verified', active: true },
      { id: 'cal-field-inv', equipment_system_id: inv.id, technician_id: 'tech-1', carrier_gal_per_1000: 1.0, calibration_status: 'field_verified', active: true },
    );

    await equipMig.down(knex);

    // Custom notes + pre-existing asset link on FlowZone #2 remain untouched.
    expect(knex.tables.equipment_systems.find((r) => r.id === 'sys-2')).toMatchObject({
      active: false,
      notes: 'Owner custom rinse instructions',
      primary_equipment_id: 'eq-existing',
    });
    // Rigs with technician calibrations are deactivated (NOT deleted) so FK cascade never wipes field calibrations.
    expect(knex.tables.equipment_systems.find((r) => r.id === fz3.id)).toMatchObject({ active: false });
    expect(knex.tables.equipment_systems.find((r) => r.id === inv.id)).toMatchObject({ active: false });
    expect(knex.tables.equipment_calibrations.map((c) => c.id).sort()).toEqual(['cal-field-3', 'cal-field-inv']);
  });

  test('preserves completion-referenced calibrations/rigs, preserves owner post-migration edits, and handles absent primary_equipment_id', async () => {
    const knex = makeFakeKnex({
      _cols: {
        equipment_systems: ['id', 'name', 'system_type', 'default_application_type', 'tank_capacity_gal', 'notes', 'active', 'updated_at'],
        equipment_calibrations: ['id', 'equipment_system_id', 'technician_id', 'carrier_gal_per_1000', 'calibration_status', 'expires_at', 'tank_size_gallons', 'active', 'verification_notes', 'calibrated_at', 'updated_at'],
        lawn_protocol_service_completions: ['id', 'equipment_system_id', 'calibration_id'],
        scheduled_services: ['id', 'assigned_equipment_system_id', 'assigned_calibration_id'],
      },
      equipment: [],
      equipment_systems: [
        { id: 'sys-2', name: C.FZ2_NAME, system_type: 'backpack', tank_capacity_gal: 4.0, active: false, notes: C.FZ2_OLD_NOTE },
      ],
      equipment_calibrations: [],
      lawn_protocol_service_completions: [],
      scheduled_services: [],
      audit_log: [],
    });

    await equipMig.up(knex);
    const fz3 = knex.tables.equipment_systems.find((r) => r.name === C.FZ3_NAME);
    const inv = knex.tables.equipment_systems.find((r) => r.name === C.INVATECH_NAME);
    const fz2Cal = knex.tables.equipment_calibrations.find((c) => c.equipment_system_id === 'sys-2');
    const fz3Cal = knex.tables.equipment_calibrations.find((c) => c.equipment_system_id === fz3.id);

    // Completion ledger is the ONLY reference to FlowZone #3 and its calibration.
    knex.tables.lawn_protocol_service_completions.push({ id: 'comp-1', equipment_system_id: fz3.id, calibration_id: fz3Cal.id });
    // Owner edits non-status calibration metadata (pressure_psi) and adds a nozzle_name to Invatech.
    fz2Cal.pressure_psi = 45;
    inv.nozzle_name = 'Mist jet #2';

    await equipMig.down(knex);

    // Completion-referenced calibration & rig are preserved (rig deactivated, never deleted).
    expect(knex.tables.equipment_calibrations.find((c) => c.id === fz3Cal.id)).toBeDefined();
    expect(knex.tables.equipment_systems.find((r) => r.id === fz3.id)).toMatchObject({ active: false });
    // Owner-configured calibration (pressure_psi) and owner-configured Invatech rig (nozzle_name) stay untouched.
    expect(knex.tables.equipment_calibrations.find((c) => c.id === fz2Cal.id)).toMatchObject({ pressure_psi: 45 });
    expect(knex.tables.equipment_systems.find((r) => r.id === inv.id)).toMatchObject({ active: true, nozzle_name: 'Mist jet #2' });
  });
});
