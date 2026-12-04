'use strict';

const mockAddByStaff = jest.fn();
const mockRetireSecondaryProfileCode = jest.fn();
jest.mock('../services/access-code-capture', () => ({
  addByStaff: (...args) => mockAddByStaff(...args),
  retireSecondaryProfileCode: (...args) => mockRetireSecondaryProfileCode(...args),
}));

const store = require('../services/property-preferences-store');

function createFakeConn({ homes = [], primaryPrefs = null, overrides = null } = {}) {
  const state = {
    primaryPrefs: primaryPrefs ? { ...primaryPrefs } : null,
    overrides: overrides ? new Map(Object.entries(overrides)) : new Map(),
    retiredAccessCodes: [],
  };

  const conn = (table) => {
    const ctx = { table, where: {}, whereNot: {}, whereNotNull: [] };
    const builder = {
      where(w) { Object.assign(ctx.where, w); return builder; },
      whereNot(col, val) { ctx.whereNot[col] = val; return builder; },
      whereNotNull(col) { ctx.whereNotNull.push(col); return builder; },
      forUpdate() { return builder; },
      forShare() { return builder; },
      async del() {
        if (table === 'property_preference_overrides') {
          for (const [propId, row] of state.overrides.entries()) {
            if (row.id === ctx.where.id) {
              state.overrides.delete(propId);
              return 1;
            }
          }
        }
        return 0;
      },
      async select() {
        if (table === 'customer_properties') {
          return homes.filter((h) => h.customer_id === ctx.where.customer_id && h.active === ctx.where.active);
        }
        if (table === 'property_preference_overrides') {
          return [...state.overrides.values()].filter((r) => r.customer_id === ctx.where.customer_id);
        }
        return [];
      },
      async first() {
        if (table === 'property_preferences') {
          return state.primaryPrefs && state.primaryPrefs.customer_id === ctx.where.customer_id ? { ...state.primaryPrefs } : null;
        }
        if (table === 'property_preference_overrides') {
          const row = state.overrides.get(ctx.where.property_id);
          return row && row.customer_id === ctx.where.customer_id ? { ...row } : null;
        }
        return null;
      },
      insert(row) {
        const exec = async () => {
          if (table === 'property_preference_overrides') {
            state.overrides.set(row.property_id, {
              id: `ov-${row.property_id}`,
              property_id: row.property_id,
              customer_id: row.customer_id,
              overrides: JSON.parse(row.overrides),
              updated_at: '2026-12-04T13:00:00Z',
            });
          } else if (table === 'property_preferences') {
            state.primaryPrefs = { ...row };
          }
          return [1];
        };
        const p = exec();
        p.onConflict = () => ({ merge: () => exec() });
        return p;
      },
      async update(patch) {
        if (table === 'property_preferences' && state.primaryPrefs?.customer_id === ctx.where.customer_id) {
          Object.assign(state.primaryPrefs, patch);
          return 1;
        }
        if (table === 'property_preference_overrides') {
          for (const [propId, row] of state.overrides.entries()) {
            if (row.id === ctx.where.id) {
              state.overrides.set(propId, { ...row, overrides: JSON.parse(patch.overrides), updated_at: '2026-12-04T13:05:00Z' });
              return 1;
            }
          }
        }
        if (table === 'customer_access_codes') {
          state.retiredAccessCodes.push({ where: ctx.where, whereNot: ctx.whereNot, patch });
          return 1;
        }
        return 0;
      },
    };
    return builder;
  };
  conn.fn = { now: () => '2026-12-04T13:05:00Z' };
  conn.raw = async () => ({ rows: [] });
  return { conn, state };
}

describe('property-preferences-store', () => {
  const CUST_1 = '11111111-1111-4111-8111-111111111111';
  const PROP_PRIMARY = '22222222-2222-4222-8222-222222222221';
  const PROP_SECOND = '22222222-2222-4222-8222-222222222222';
  const PROP_OTHER_CUST = '33333333-3333-4333-8333-333333333333';

  beforeEach(() => jest.clearAllMocks());

  test('returns primary preferences with inherited=false when no propertyId or primary propertyId is passed', async () => {
    const { conn } = createFakeConn({
      homes: [
        { id: PROP_PRIMARY, customer_id: CUST_1, active: true, is_primary: true },
        { id: PROP_SECOND, customer_id: CUST_1, active: true, is_primary: false },
      ],
      primaryPrefs: { customer_id: CUST_1, neighborhood_gate_code: '#1111', contact_preference: 'text' },
    });
    const r1 = await store.readEffectivePreferences(conn, CUST_1, null);
    expect(r1).toMatchObject({ inherited: false, isSecondary: false, prefs: { neighborhood_gate_code: '#1111' } });
    const r2 = await store.readEffectivePreferences(conn, CUST_1, PROP_PRIMARY);
    expect(r2).toMatchObject({ inherited: false, isSecondary: false, propertyId: PROP_PRIMARY, prefs: { neighborhood_gate_code: '#1111' } });
  });

  test('returns inherited primary preferences for a secondary home before its first save', async () => {
    const { conn } = createFakeConn({
      homes: [
        { id: PROP_PRIMARY, customer_id: CUST_1, active: true, is_primary: true },
        { id: PROP_SECOND, customer_id: CUST_1, active: true, is_primary: false },
      ],
      primaryPrefs: { customer_id: CUST_1, neighborhood_gate_code: '#1111', pet_count: 1, contact_preference: 'email' },
    });
    const r = await store.readEffectivePreferences(conn, CUST_1, PROP_SECOND);
    expect(r).toMatchObject({
      inherited: true,
      isSecondary: true,
      propertyId: PROP_SECOND,
      prefs: { neighborhood_gate_code: '#1111', pet_count: 1, contact_preference: 'email' },
    });
  });

  test('rejects invalid UUID or another customer\'s propertyId', async () => {
    const { conn } = createFakeConn({
      homes: [{ id: PROP_PRIMARY, customer_id: CUST_1, active: true, is_primary: true }],
    });
    expect(await store.resolveTargetProperty(conn, CUST_1, 'not-a-uuid')).toMatchObject({ status: 400 });
    expect(await store.resolveTargetProperty(conn, CUST_1, PROP_OTHER_CUST)).toMatchObject({ status: 404 });
  });

  test('sparse override stores only explicitly saved fields (never snapshotting primary access codes) and returns pre-write contact_preference', async () => {
    mockAddByStaff.mockResolvedValue({ ok: true, row: { id: 'code-sec-1' } });
    const { conn, state } = createFakeConn({
      homes: [
        { id: PROP_PRIMARY, customer_id: CUST_1, active: true, is_primary: true },
        { id: PROP_SECOND, customer_id: CUST_1, active: true, is_primary: false },
      ],
      primaryPrefs: {
        id: 'pp-1', customer_id: CUST_1, neighborhood_gate_code: '#1111', lockbox_code: '9999',
        pet_count: 2, contact_preference: 'text',
      },
    });
    const res = await store.writeSecondaryPreferences(conn, CUST_1, PROP_SECOND, {
      neighborhood_gate_code: '#2222',
      pet_count: 0,
      contact_preference: 'call',
    }, { primaryRow: state.primaryPrefs, adminUserId: 'admin-1' });

    // Previous snapshot preserves pre-write contact_preference so change emails compare accurately.
    expect(res.previous.contact_preference).toBe('text');

    // Primary home gate code & pets are untouched; contact_preference updated customer-wide.
    expect(state.primaryPrefs.neighborhood_gate_code).toBe('#1111');
    expect(state.primaryPrefs.pet_count).toBe(2);
    expect(state.primaryPrefs.contact_preference).toBe('call');

    // Sparse override row NEVER snapshots primary lockbox_code.
    expect(state.overrides.get(PROP_SECOND).overrides).toEqual({
      neighborhood_gate_code: '#2222',
      pet_count: 0,
    });

    // If primary lockbox_code is later retired, secondary read immediately reflects the retirement.
    state.primaryPrefs.lockbox_code = null;
    const readSec = await store.readEffectivePreferences(conn, CUST_1, PROP_SECOND);
    expect(readSec).toMatchObject({
      inherited: false,
      isSecondary: true,
      prefs: {
        neighborhood_gate_code: '#2222',
        lockbox_code: null,
        pet_count: 0,
        contact_preference: 'call',
      },
    });
    expect(mockAddByStaff).toHaveBeenCalledWith(conn, expect.objectContaining({
      customerId: CUST_1,
      propertyId: PROP_SECOND,
      kind: 'neighborhood_gate',
      code: '#2222',
    }));
  });

  test('preserves native JSON arrays in JSONB overrides when callers pass stringified JSON_FIELDS', async () => {
    const { conn, state } = createFakeConn({
      homes: [
        { id: PROP_PRIMARY, customer_id: CUST_1, active: true, is_primary: true },
        { id: PROP_SECOND, customer_id: CUST_1, active: true, is_primary: false },
      ],
      primaryPrefs: {
        id: 'pp-1', customer_id: CUST_1, watering_days: '["Mon","Thu"]', mowing_days: '["Fri"]',
      },
    });
    await store.writeSecondaryPreferences(conn, CUST_1, PROP_SECOND, {
      watering_days: '["Tue","Sat"]',
      pets_structured: '[{"name":"Biscuit","species":"dog"}]',
    }, { primaryRow: state.primaryPrefs });

    const stored = state.overrides.get(PROP_SECOND).overrides;
    expect(Array.isArray(stored.watering_days)).toBe(true);
    expect(stored.watering_days).toEqual(['Tue', 'Sat']);
    expect(stored.pets_structured).toEqual([{ name: 'Biscuit', species: 'dog' }]);
    const readSec = await store.readEffectivePreferences(conn, CUST_1, PROP_SECOND);
    expect(readSec.prefs.mowing_days).toEqual(['Fri']);
  });

  test('contact-only edit on a secondary home updates customer-wide contact_preference without creating an override row', async () => {
    const { conn, state } = createFakeConn({
      homes: [
        { id: PROP_PRIMARY, customer_id: CUST_1, active: true, is_primary: true },
        { id: PROP_SECOND, customer_id: CUST_1, active: true, is_primary: false },
      ],
      primaryPrefs: { id: 'pp-1', customer_id: CUST_1, contact_preference: 'text', neighborhood_gate_code: '#1111' },
    });
    const res = await store.writeSecondaryPreferences(conn, CUST_1, PROP_SECOND, {
      contact_preference: 'email',
    }, { primaryRow: state.primaryPrefs });

    expect(res.skippedOverride).toBe(true);
    expect(state.primaryPrefs.contact_preference).toBe('email');
    expect(state.overrides.size).toBe(0);
    const readSec = await store.readEffectivePreferences(conn, CUST_1, PROP_SECOND);
    expect(readSec.inherited).toBe(true);
    expect(readSec.prefs.contact_preference).toBe('email');
  });

  test('propagates addByStaff refusals using real res.code shape and retires previous override code on duplicate_active', async () => {
    const { conn, state } = createFakeConn({
      homes: [
        { id: PROP_PRIMARY, customer_id: CUST_1, active: true, is_primary: true },
        { id: PROP_SECOND, customer_id: CUST_1, active: true, is_primary: false },
      ],
      primaryPrefs: { id: 'pp-1', customer_id: CUST_1 },
      overrides: {
        [PROP_SECOND]: {
          id: 'ov-sec', customer_id: CUST_1, property_id: PROP_SECOND,
          overrides: { neighborhood_gate_code: '#1111' },
        },
      },
    });

    mockAddByStaff.mockResolvedValueOnce({ ok: false, status: 400, code: 'code_too_long' });
    await expect(store.writeSecondaryPreferences(conn, CUST_1, PROP_SECOND, {
      neighborhood_gate_code: '123456789012345678901234567890123456789012345',
    }, { primaryRow: state.primaryPrefs })).rejects.toMatchObject({
      code: 'ACCESS_CODE_REJECTED',
      field: 'neighborhood_gate_code',
      status: 400,
    });

    const dup = createFakeConn({
      homes: [
        { id: PROP_PRIMARY, customer_id: CUST_1, active: true, is_primary: true },
        { id: PROP_SECOND, customer_id: CUST_1, active: true, is_primary: false },
      ],
      primaryPrefs: { id: 'pp-1', customer_id: CUST_1 },
      overrides: {
        [PROP_SECOND]: {
          id: 'ov-sec', customer_id: CUST_1, property_id: PROP_SECOND,
          overrides: { neighborhood_gate_code: '#1111' },
        },
      },
    });
    mockAddByStaff.mockResolvedValueOnce({ ok: false, status: 409, code: 'duplicate_active' });
    await expect(store.writeSecondaryPreferences(dup.conn, CUST_1, PROP_SECOND, {
      neighborhood_gate_code: '#2222',
    }, { primaryRow: dup.state.primaryPrefs, adminUserId: 'admin-1' })).resolves.toMatchObject({
      next: { neighborhood_gate_code: '#2222' },
    });
    expect(mockRetireSecondaryProfileCode).toHaveBeenCalledWith(dup.conn, expect.objectContaining({
      customerId: CUST_1,
      propertyId: PROP_SECOND,
      kind: 'neighborhood_gate',
      code: '#1111',
    }));
  });

  test('primary-home promotion preserves partial sod coverage (sod_covers) and moves old primary prefs to override', async () => {
    const { conn, state } = createFakeConn({
      homes: [
        { id: PROP_PRIMARY, customer_id: CUST_1, active: true, is_primary: true },
        { id: PROP_SECOND, customer_id: CUST_1, active: true, is_primary: false },
      ],
      primaryPrefs: {
        id: 'pp-1', customer_id: CUST_1, neighborhood_gate_code: '#1111', pet_count: 2,
      },
      overrides: {
        [PROP_SECOND]: {
          id: 'ov-sec', customer_id: CUST_1, property_id: PROP_SECOND,
          overrides: {
            neighborhood_gate_code: '#2222',
            sod_laid_on: '2026-11-20',
            sod_covers: 'partial',
            sod_area: 'front_yard',
          },
        },
      },
    });
    const prep = await store.preparePrimaryFlipPreferences(conn, CUST_1, {
      oldPrimaryId: PROP_PRIMARY,
      newPrimaryId: PROP_SECOND,
    });
    // Simulate moved-home fanout clearing primary row columns before finish.
    state.primaryPrefs.sod_laid_on = null;
    state.primaryPrefs.sod_covers = null;
    state.primaryPrefs.sod_area = null;
    state.primaryPrefs.neighborhood_gate_code = null;

    await store.finishPrimaryFlipPreferences(conn, CUST_1, prep);

    expect(state.primaryPrefs).toMatchObject({
      neighborhood_gate_code: '#2222',
      sod_laid_on: '2026-11-20',
      sod_covers: 'partial',
      sod_area: 'front_yard',
    });
    expect(state.overrides.has(PROP_SECOND)).toBe(false);
    expect(state.overrides.get(PROP_PRIMARY).overrides).toMatchObject({
      neighborhood_gate_code: '#1111',
      pet_count: 2,
    });
  });

  test('readAllCustomerAccessCodeSources returns primary and all secondary override code sources for redaction', async () => {
    const { conn } = createFakeConn({
      primaryPrefs: { customer_id: CUST_1, neighborhood_gate_code: '#1111' },
      overrides: {
        [PROP_SECOND]: {
          id: 'ov-1', customer_id: CUST_1, property_id: PROP_SECOND,
          overrides: { neighborhood_gate_code: '#2222', lockbox_code: '5678' },
        },
      },
    });
    const sources = await store.readAllCustomerAccessCodeSources(conn, CUST_1);
    expect(sources).toHaveLength(2);
    expect(sources[0].neighborhood_gate_code).toBe('#1111');
    expect(sources[1].lockbox_code).toBe('5678');
  });
});
