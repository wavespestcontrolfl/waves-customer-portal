'use strict';

const migration = require('../models/migrations/20261208120000_service_timeframes_and_honey_bee_split');
const { normalizeRequirements, isNoPesticideCloseoutEligible } = require('../services/service-closeout-requirements');
const { classifyCatalogRow } = require('../config/completion-lane-registry');
const { isReportAfterPayHoldSkippedService } = require('../services/invoice-issued-closeout');

const SERVICE_CLOSEOUT_COLS = {
  requires_service_report: {},
  requires_application_log: {},
  required_photo_count: {},
  requires_customer_signature: {},
  requires_customer_notice: {},
  closeout_requirements_source: {},
};

function makeFakeKnex(initialServices = [], { serviceCols = SERVICE_CLOSEOUT_COLS, tables = ['services', 'system_settings'] } = {}) {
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
      columnInfo() {
        return Promise.resolve(table === 'services' ? serviceCols : {});
      },
      first() {
        if (table === 'services') {
          const hit = services.find((r) => Object.entries(whereObj).every(([k, v]) => r[k] === v));
          return Promise.resolve(hit ? { ...hit } : null);
        }
        if (table === 'system_settings') {
          const hit = settings.get(whereObj.key);
          return Promise.resolve(hit ? { key: whereObj.key, value: hit } : null);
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
        if (table === 'system_settings') {
          settings.delete(whereObj.key);
          return Promise.resolve(1);
        }
        throw new Error(`Unexpected hard DELETE on ${table} — rollback must stay non-destructive`);
      },
    };
    return chain;
  }

  query.fn = { now: () => new Date('2026-12-08T12:00:00Z') };
  query.schema = {
    hasTable: async (name) => tables.includes(name),
  };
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
    expect(CATALOG_UPDATES.find((s) => s.service_key === 'bora_care').booking_enabled).toBe(false);
  });

  test('up() calibrates durations, sets explicit FDACS closeout requirements on honey_bee_removal, and is idempotent', async () => {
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
    expect(byKey('bora_care')).toMatchObject({ default_duration_minutes: 195, min_duration_minutes: 60, max_duration_minutes: 360, booking_enabled: false });
    expect(byKey('termite_liquid')).toMatchObject({ default_duration_minutes: 270, booking_enabled: false });

    const honeyBee = byKey('honey_bee_removal');
    expect(honeyBee).toMatchObject({
      name: 'Honey Bee Removal Service',
      default_duration_minutes: 45,
      booking_enabled: false,
      is_active: true,
      requires_application_log: true,
      closeout_requirements_source: migration._test.CLOSEOUT_SOURCE_MARKER,
    });
    // normalizeRequirements honors the explicit FDACS closeout marker instead of falling back to inferred_v1.
    expect(normalizeRequirements(honeyBee)).toMatchObject({
      requiresServiceReport: true,
      requiresApplicationLog: true,
      requiresCustomerNotice: true,
      source: migration._test.CLOSEOUT_SOURCE_MARKER,
    });

    // Idempotent second up() does not duplicate honey_bee_removal or overwrite rollback snapshot.
    await migration.up(knex);
    expect(knex._services.filter((r) => r.service_key === 'honey_bee_removal')).toHaveLength(1);
    const savedState = JSON.parse(knex._settings.get(migration._test.STATE_KEY));
    expect(savedState.previous.cockroach_control.before).toEqual({
      default_duration_minutes: 60, min_duration_minutes: 45, max_duration_minutes: 90, booking_enabled: false,
    });
    expect(isNoPesticideCloseoutEligible({ serviceKey: 'honey_bee_removal', serviceType: 'Honey Bee Removal Service' })).toBe(true);
    expect(classifyCatalogRow({ service_key: 'honey_bee_removal', billing_type: 'one_time', is_active: true, is_archived: false })).toMatchObject({
      lane: 'one_time_generic_by_design',
      flags: [],
    });
  });

  test('up -> down -> up preserves post-deploy staff overrides, never hard-deletes, and cleanly reactivates honey_bee_removal', async () => {
    const knex = makeFakeKnex([
      { id: 'svc-1', service_key: 'bee_wasp_removal', default_duration_minutes: 45, min_duration_minutes: 20, max_duration_minutes: 90, booking_enabled: true },
      { id: 'svc-2', service_key: 'cockroach_control', default_duration_minutes: 60, min_duration_minutes: 45, max_duration_minutes: 90, booking_enabled: false },
      { id: 'svc-4', service_key: 'bora_care', default_duration_minutes: 120, min_duration_minutes: 60, max_duration_minutes: 240, booking_enabled: true },
    ]);
    const byKey = (k) => knex._services.find((r) => r.service_key === k);

    await migration.up(knex);
    const firstId = byKey('honey_bee_removal').id;

    // Simulate a staff post-deploy override: staff turned booking_enabled=false on bee_wasp_removal after deploy.
    byKey('bee_wasp_removal').booking_enabled = false;

    // down() restores untouched columns, preserves the staff post-deploy override, and deactivates honey_bee_removal.
    await migration.down(knex);
    expect(byKey('bee_wasp_removal')).toMatchObject({ default_duration_minutes: 45, max_duration_minutes: 90, booking_enabled: false });
    expect(byKey('cockroach_control')).toMatchObject({ default_duration_minutes: 60, booking_enabled: false });
    expect(byKey('bora_care')).toMatchObject({ default_duration_minutes: 120, booking_enabled: true });
    expect(byKey('honey_bee_removal')).toMatchObject({
      id: firstId, is_active: false, is_archived: true, booking_enabled: false, customer_visible: false,
    });

    // Re-applying up() reactivates the retained honey_bee_removal row with the same ID and explicit closeout flags.
    await migration.up(knex);
    expect(knex._services.filter((r) => r.service_key === 'honey_bee_removal')).toHaveLength(1);
    expect(byKey('honey_bee_removal')).toMatchObject({
      id: firstId,
      is_active: true,
      is_archived: false,
      customer_visible: true,
      booking_enabled: false,
      requires_application_log: true,
      closeout_requirements_source: migration._test.CLOSEOUT_SOURCE_MARKER,
    });
  });

  test('up() fails closed before mutating services when system_settings table is missing', async () => {
    const knex = makeFakeKnex([
      { id: 'svc-1', service_key: 'cockroach_control', default_duration_minutes: 60, min_duration_minutes: 45, max_duration_minutes: 90, booking_enabled: false },
    ], { tables: ['services'] });
    await expect(migration.up(knex)).rejects.toThrow(/system_settings/i);
    expect(knex._services[0].default_duration_minutes).toBe(60);
    expect(knex._services[0].booking_enabled).toBe(false);
  });

  test('down() preserves valid duration range when staff lowered default_duration_minutes post-deploy', async () => {
    const knex = makeFakeKnex([
      { id: 'svc-1', service_key: 'cockroach_control', default_duration_minutes: 60, min_duration_minutes: 45, max_duration_minutes: 90, booking_enabled: false },
    ]);
    await migration.up(knex);
    // Staff changed default_duration_minutes from 45 down to 35 (leaves min=30 untouched); restoring min=45 alone would create min(45) > default(35).
    knex._services[0].default_duration_minutes = 35;
    await migration.down(knex);
    expect(knex._services[0].min_duration_minutes).toBeLessThanOrEqual(knex._services[0].default_duration_minutes);
    expect(knex._services[0].default_duration_minutes).toBeLessThanOrEqual(knex._services[0].max_duration_minutes);
    expect(knex._services[0].booking_enabled).toBe(false);
  });

  test('honey_bee_removal matches bee_wasp_removal on quick-call closeout, specialty preset alias, and protocol matcher', () => {
    expect(isReportAfterPayHoldSkippedService({ serviceKey: 'honey_bee_removal' })).toBe(true);
    expect(isReportAfterPayHoldSkippedService({ serviceName: 'Honey Bee Removal Service' })).toBe(true);
    expect(isReportAfterPayHoldSkippedService({ serviceKey: 'pest_control' })).toBe(false);
    const { specialtyServiceKey } = require('../../shared/specialty-service-closeouts');
    expect(specialtyServiceKey({ serviceKey: 'honey_bee_removal', serviceType: 'Colony removal' })).toBe('bee_wasp_removal');
    const { matchServiceProtocol } = require('../services/protocol-matcher');
    const stubPrograms = { bee_wasp: { visits: [{ visit: 1, title: 'Bee & Wasp' }] } };
    expect(matchServiceProtocol(stubPrograms, 'Colony removal', { serviceKey: 'honey_bee_removal' })).toMatchObject({
      programKey: 'bee_wasp', reason: 'bee_wasp_removal', matched: true,
    });
  });
});
