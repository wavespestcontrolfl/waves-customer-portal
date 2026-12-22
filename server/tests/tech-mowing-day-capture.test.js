'use strict';

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/technician-visit-scope', () => ({
  visitMatchesPrimaryHomeForTechAccess: jest.fn(),
  loadActiveHomesByCustomerIds: jest.fn(async () => new Map()),
}));

const {
  visitMatchesPrimaryHomeForTechAccess,
} = require('../services/technician-visit-scope');
const {
  parseTechMowingDayCapture,
  canShowTechMowDayCapture,
  applyTechMowingDayCaptureToPrefs,
} = require('../services/tech-mowing-day-capture');
const { technicianMayReach } = require('../middleware/technician-scope');

const LAWN_SVC = {
  id: 'svc-1',
  customer_id: 'cust-1',
  service_type: 'Every 6 Weeks Lawn Care Service',
};

function makeFakeTrx({ visit = LAWN_SVC, prefs = null, updateCount = 1, insertOk = true, throwOnPrefs = false } = {}) {
  const inserts = [];
  const updates = [];
  const rawCalls = [];
  let currentPrefs = prefs;

  const trx = jest.fn((table) => {
    if (table === 'scheduled_services') {
      return { where: () => ({ first: async () => visit }) };
    }
    if (table === 'customers') {
      return { where: () => ({ first: async () => ({ id: visit?.customer_id || 'cust-1' }) }) };
    }
    if (table === 'property_preferences') {
      const builder = {
        where: () => builder,
        whereRaw: () => builder,
        first: async () => {
          if (throwOnPrefs) throw new Error('prefs read failed');
          return currentPrefs;
        },
        insert: (row) => {
          inserts.push(row);
          if (insertOk) currentPrefs = { id: 'pref-new', ...row };
          return {
            onConflict: () => ({
              ignore: () => ({
                returning: async () => (insertOk ? [{ id: 'pref-new' }] : []),
              }),
            }),
          };
        },
        update: async (patch) => {
          updates.push(patch);
          if (updateCount > 0) currentPrefs = { ...(currentPrefs || {}), ...patch };
          return updateCount;
        },
      };
      return builder;
    }
    throw new Error(`Unexpected table ${table}`);
  });
  trx.raw = jest.fn(async (sql, bindings) => { rawCalls.push({ sql, bindings }); });
  return { trx, inserts, updates, rawCalls };
}

beforeEach(() => {
  jest.clearAllMocks();
  visitMatchesPrimaryHomeForTechAccess.mockResolvedValue(true);
});

describe('parseTechMowingDayCapture', () => {
  test('validates canonical Mon..Sun via PREFS_FIELD_SCHEMAS.mowingDays and optional replacingDay', () => {
    expect(parseTechMowingDayCapture({ mowingDay: 'Wed' })).toEqual({ errors: [], mowingDay: 'Wed', replacingDay: null });
    expect(parseTechMowingDayCapture({ mowingDay: 'Thu', replacingDay: 'Wed' })).toEqual({ errors: [], mowingDay: 'Thu', replacingDay: 'Wed' });
    expect(parseTechMowingDayCapture({ mowingDay: 'Wednesday' }).errors.length).toBeGreaterThan(0);
    expect(parseTechMowingDayCapture({ mowingDay: '' }).errors.length).toBeGreaterThan(0);
    expect(parseTechMowingDayCapture({ mowingDay: 'Wed', replacingDay: 'Funday' }).errors.length).toBeGreaterThan(0);
  });
});

describe('canShowTechMowDayCapture', () => {
  test('true only for Lawn Care Service at primary home when nothing is saved under Mowing', async () => {
    const { trx } = makeFakeTrx({ prefs: null });
    expect(await canShowTechMowDayCapture({ svc: LAWN_SVC, knex: trx })).toBe(true);
    const { trx: emptyTrx } = makeFakeTrx({ prefs: { mowing_days: [], mowing_time_of_day: '', mowing_notes: '  ' } });
    expect(await canShowTechMowDayCapture({ svc: LAWN_SVC, knex: emptyTrx })).toBe(true);
  });

  test('false when customer already saved days, time of day, or notes', async () => {
    for (const prefs of [
      { mowing_days: ['Tue'], mowing_time_of_day: null, mowing_notes: null },
      { mowing_days: [], mowing_time_of_day: 'morning', mowing_notes: null },
      { mowing_days: [], mowing_time_of_day: null, mowing_notes: 'Crew comes biweekly' },
    ]) {
      const { trx } = makeFakeTrx({ prefs });
      expect(await canShowTechMowDayCapture({ svc: LAWN_SVC, knex: trx })).toBe(false);
    }
  });

  test('false for secondary home, non-lawn service, or read failure', async () => {
    visitMatchesPrimaryHomeForTechAccess.mockResolvedValueOnce(false);
    const { trx: secondary } = makeFakeTrx({ prefs: null });
    expect(await canShowTechMowDayCapture({ svc: LAWN_SVC, knex: secondary })).toBe(false);

    const { trx: pest } = makeFakeTrx({ prefs: null });
    expect(await canShowTechMowDayCapture({ svc: { ...LAWN_SVC, service_type: 'Quarterly Pest Control' }, knex: pest })).toBe(false);

    const { trx: failing } = makeFakeTrx({ throwOnPrefs: true });
    expect(await canShowTechMowDayCapture({ svc: LAWN_SVC, knex: failing })).toBe(false);
  });
});

describe('applyTechMowingDayCaptureToPrefs', () => {
  test('inserts mowing_days when nothing is saved and takes the property-preferences advisory lock', async () => {
    const { trx, inserts, rawCalls } = makeFakeTrx({ prefs: null });
    const res = await applyTechMowingDayCaptureToPrefs({
      trx, customerId: 'cust-1', serviceId: 'svc-1', mowingDay: 'Wed', replacingDay: null,
    });
    expect(res).toEqual({ ok: true, mowingDays: ['Wed'] });
    expect(rawCalls[0].bindings).toEqual(['property-preferences', 'cust-1']);
    expect(inserts).toHaveLength(1);
    expect(inserts[0].mowing_days).toBe('["Wed"]');
  });

  test('allows fixing a wrong tap in the same sheet via replacingDay', async () => {
    const { trx, updates } = makeFakeTrx({
      prefs: { id: 'p1', mowing_days: ['Wed'], mowing_time_of_day: null, mowing_notes: null },
    });
    const res = await applyTechMowingDayCaptureToPrefs({
      trx, customerId: 'cust-1', serviceId: 'svc-1', mowingDay: 'Thu', replacingDay: 'Wed',
    });
    expect(res).toEqual({ ok: true, mowingDays: ['Thu'] });
    expect(updates).toHaveLength(1);
    expect(updates[0].mowing_days).toBe('["Thu"]');
  });

  test('never overwrites customer saved day, time, or notes (409 MOWING_ALREADY_SAVED)', async () => {
    const { trx, updates } = makeFakeTrx({
      prefs: { id: 'p1', mowing_days: ['Tue'], mowing_time_of_day: null, mowing_notes: null },
    });
    const res = await applyTechMowingDayCaptureToPrefs({
      trx, customerId: 'cust-1', serviceId: 'svc-1', mowingDay: 'Thu', replacingDay: null,
    });
    expect(res).toMatchObject({ ok: false, status: 409, code: 'MOWING_ALREADY_SAVED', existingMowingDays: ['Tue'] });
    expect(updates).toHaveLength(0);

    const { trx: notesTrx } = makeFakeTrx({
      prefs: { id: 'p1', mowing_days: ['Wed'], mowing_time_of_day: null, mowing_notes: 'HOA mows Wed' },
    });
    const notesRes = await applyTechMowingDayCaptureToPrefs({
      trx: notesTrx, customerId: 'cust-1', serviceId: 'svc-1', mowingDay: 'Thu', replacingDay: 'Wed',
    });
    expect(notesRes).toMatchObject({ ok: false, status: 409, code: 'MOWING_ALREADY_SAVED', hasMowingDetails: true });
  });

  test('returns 409 if a concurrent writer beats the SQL CAS update', async () => {
    const { trx } = makeFakeTrx({
      prefs: { id: 'p1', mowing_days: [], mowing_time_of_day: null, mowing_notes: null },
      updateCount: 0,
    });
    const res = await applyTechMowingDayCaptureToPrefs({
      trx, customerId: 'cust-1', serviceId: 'svc-1', mowingDay: 'Wed', replacingDay: null,
    });
    expect(res).toMatchObject({ ok: false, status: 409, code: 'MOWING_ALREADY_SAVED' });
  });

  test('blocks another home (409), wrong customer (404), and non-lawn service (400)', async () => {
    visitMatchesPrimaryHomeForTechAccess.mockResolvedValueOnce(false);
    const { trx: otherHome } = makeFakeTrx({ prefs: null });
    expect(await applyTechMowingDayCaptureToPrefs({
      trx: otherHome, customerId: 'cust-1', serviceId: 'svc-1', mowingDay: 'Wed',
    })).toMatchObject({ ok: false, status: 409 });

    const { trx: wrongCust } = makeFakeTrx({ visit: { ...LAWN_SVC, customer_id: 'cust-other' } });
    expect(await applyTechMowingDayCaptureToPrefs({
      trx: wrongCust, customerId: 'cust-1', serviceId: 'svc-1', mowingDay: 'Wed',
    })).toMatchObject({ ok: false, status: 404 });

    const { trx: nonLawn } = makeFakeTrx({ visit: { ...LAWN_SVC, service_type: 'Tree & Shrub Care Service' } });
    expect(await applyTechMowingDayCaptureToPrefs({
      trx: nonLawn, customerId: 'cust-1', serviceId: 'svc-1', mowingDay: 'Wed',
    })).toMatchObject({ ok: false, status: 400 });
  });

  test('technician-scope allows POST /api/admin/lawn-assessment/mowing-day only', () => {
    expect(technicianMayReach('POST', '/api/admin/lawn-assessment/mowing-day')).toBe(true);
    expect(technicianMayReach('GET', '/api/admin/lawn-assessment/mowing-day')).toBe(false);
  });
});
