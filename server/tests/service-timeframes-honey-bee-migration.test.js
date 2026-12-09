'use strict';

const migration = require('../models/migrations/20261208120000_service_timeframes_and_honey_bee_split');

function makeFakeKnex(initialServices = [], { hasAppLogCol = true, scheduledServices = [], serviceRecords = [] } = {}) {
  const services = initialServices.map((r) => ({ ...r }));
  const settings = new Map();
  let nextId = 1;

  function query(table) {
    let whereObj = {};
    const chain = {
      where(arg) {
        if (arg && typeof arg === 'object') whereObj = { ...whereObj, ...arg };
        return chain;
      },
      forUpdate() { return chain; },
      first() {
        if (table === 'services') {
          const hit = services.find((r) => Object.entries(whereObj).every(([k, v]) => r[k] === v));
          return Promise.resolve(hit ? { ...hit } : null);
        }
        if (table === 'system_settings') {
          const hit = settings.get(whereObj.key);
          return Promise.resolve(hit ? { key: whereObj.key, value: hit } : null);
        }
        if (table === 'scheduled_services') {
          const hit = scheduledServices.find((r) => Object.entries(whereObj).every(([k, v]) => r[k] === v));
          return Promise.resolve(hit || null);
        }
        if (table === 'service_records') {
          const hit = serviceRecords.find((r) => Object.entries(whereObj).every(([k, v]) => r[k] === v));
          return Promise.resolve(hit || null);
        }
        return Promise.resolve(null);
      },
      update(patch) {
        if (table === 'services') {
          let count = 0;
          for (const r of services) {
            if (Object.entries(whereObj).every(([k, v]) => r[k] === v)) {
              Object.assign(r, patch);
              count += 1;
            }
          }
          return Promise.resolve(count);
        }
        if (table === 'system_settings') {
          if (settings.has(whereObj.key)) settings.set(whereObj.key, patch.value);
          return Promise.resolve(1);
        }
        return Promise.resolve(0);
      },
      insert(row) {
        const insertChain = {
          onConflict() { return insertChain; },
          ignore() { return insertChain; },
          returning() {
            if (table === 'services') {
              const dup = services.find((r) => r.service_key === row.service_key);
              if (dup) return Promise.resolve([]);
              const created = { id: `svc-new-${nextId++}`, ...row };
              services.push(created);
              return Promise.resolve([{ id: created.id }]);
            }
            return Promise.resolve([]);
          },
          then(resolve, reject) {
            if (table === 'system_settings') {
              settings.set(row.key, row.value);
              return Promise.resolve(1).then(resolve, reject);
            }
            return Promise.resolve(0).then(resolve, reject);
          },
        };
        return insertChain;
      },
      del() {
        if (table === 'services') {
          const idx = services.findIndex((r) => Object.entries(whereObj).every(([k, v]) => r[k] === v));
          if (idx >= 0) services.splice(idx, 1);
          return Promise.resolve(idx >= 0 ? 1 : 0);
        }
        if (table === 'system_settings') {
          settings.delete(whereObj.key);
          return Promise.resolve(1);
        }
        return Promise.resolve(0);
      },
    };
    return chain;
  }

  query.fn = { now: () => new Date('2026-12-08T12:00:00Z') };
  query.schema = {
    hasTable: async (name) => ['services', 'system_settings', 'scheduled_services', 'service_records'].includes(name),
    hasColumn: async (table, col) => table === 'services' && col === 'requires_application_log' && hasAppLogCol,
  };
  query.transaction = async (fn) => fn(query);
  query._services = services;
  query._settings = settings;
  return query;
}

describe('20261208120000_service_timeframes_and_honey_bee_split migration', () => {
  test('all CATALOG_UPDATES and HONEY_BEE_ROW satisfy min <= default <= max and valid lengths', () => {
    const { STATE_KEY, CATALOG_UPDATES, HONEY_BEE_ROW } = migration._test;
    expect(STATE_KEY.length).toBeLessThanOrEqual(100);
    for (const spec of [...CATALOG_UPDATES, HONEY_BEE_ROW]) {
      expect(spec.service_key.length).toBeLessThanOrEqual(80);
      expect(spec.min_duration_minutes).toBeLessThanOrEqual(spec.default_duration_minutes);
      expect(spec.default_duration_minutes).toBeLessThanOrEqual(spec.max_duration_minutes);
    }
    expect(HONEY_BEE_ROW.service_key).toBe('honey_bee_removal');
    expect(HONEY_BEE_ROW.default_duration_minutes).toBe(45);
    expect(HONEY_BEE_ROW.booking_enabled).toBe(false);
  });

  test('up() calibrates catalog durations, unlocks safe short services, inserts honey_bee_removal, and is idempotent on re-run', async () => {
    const knex = makeFakeKnex([
      { id: 'svc-1', service_key: 'cockroach_control', default_duration_minutes: 60, min_duration_minutes: 45, max_duration_minutes: 90, booking_enabled: false },
      { id: 'svc-2', service_key: 'vehicle_german_roach', default_duration_minutes: 45, min_duration_minutes: 30, max_duration_minutes: 60, booking_enabled: false },
      { id: 'svc-3', service_key: 'bee_wasp_removal', default_duration_minutes: 45, min_duration_minutes: 20, max_duration_minutes: 90, booking_enabled: true },
      { id: 'svc-4', service_key: 'bora_care', default_duration_minutes: 120, min_duration_minutes: 60, max_duration_minutes: 240, booking_enabled: true },
      { id: 'svc-5', service_key: 'termite_liquid', default_duration_minutes: 180, min_duration_minutes: 120, max_duration_minutes: 360, booking_enabled: true },
    ]);

    await migration.up(knex);
    const byKey = (k) => knex._services.find((r) => r.service_key === k);

    expect(byKey('cockroach_control')).toMatchObject({ default_duration_minutes: 45, min_duration_minutes: 30, max_duration_minutes: 90, booking_enabled: true });
    expect(byKey('vehicle_german_roach')).toMatchObject({ default_duration_minutes: 30, min_duration_minutes: 20, max_duration_minutes: 60, booking_enabled: true });
    expect(byKey('bee_wasp_removal')).toMatchObject({ default_duration_minutes: 30, min_duration_minutes: 20, max_duration_minutes: 45, booking_enabled: true });
    expect(byKey('bora_care')).toMatchObject({ default_duration_minutes: 195, min_duration_minutes: 60, max_duration_minutes: 360, booking_enabled: true });
    expect(byKey('termite_liquid')).toMatchObject({ default_duration_minutes: 270, booking_enabled: false });

    const honeyBee = byKey('honey_bee_removal');
    expect(honeyBee).toMatchObject({
      name: 'Honey Bee Removal Service',
      default_duration_minutes: 45,
      booking_enabled: false,
      is_active: true,
      requires_application_log: true,
    });

    // Idempotent second up() does not duplicate honey_bee_removal or overwrite rollback snapshot.
    await migration.up(knex);
    expect(knex._services.filter((r) => r.service_key === 'honey_bee_removal')).toHaveLength(1);
    const savedState = JSON.parse(knex._settings.get(migration._test.STATE_KEY));
    expect(savedState.previous.cockroach_control).toEqual({
      default_duration_minutes: 60, min_duration_minutes: 45, max_duration_minutes: 90, booking_enabled: false,
    });

    // down() restores prior values and deletes unreferenced honey_bee_removal.
    await migration.down(knex);
    expect(byKey('cockroach_control')).toMatchObject({ default_duration_minutes: 60, min_duration_minutes: 45, max_duration_minutes: 90, booking_enabled: false });
    expect(byKey('termite_liquid')).toMatchObject({ default_duration_minutes: 180, booking_enabled: true });
    expect(byKey('honey_bee_removal')).toBeUndefined();
    expect(knex._settings.has(migration._test.STATE_KEY)).toBe(false);
  });

  test('down() deactivates honey_bee_removal instead of deleting when referenced by scheduled_services', async () => {
    const scheduledServices = [];
    const knex = makeFakeKnex([
      { id: 'svc-1', service_key: 'bee_wasp_removal', default_duration_minutes: 45, min_duration_minutes: 20, max_duration_minutes: 90, booking_enabled: true },
    ], { scheduledServices });

    await migration.up(knex);
    const honeyBee = knex._services.find((r) => r.service_key === 'honey_bee_removal');
    scheduledServices.push({ id: 'visit-hb-1', service_id: honeyBee.id });

    await migration.down(knex);
    const afterDown = knex._services.find((r) => r.service_key === 'honey_bee_removal');
    expect(afterDown).toMatchObject({ id: honeyBee.id, is_active: false, booking_enabled: false });
  });
});
