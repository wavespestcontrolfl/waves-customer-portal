/**
 * package-followup-booking — visit 2 of a two-treatment package (cockroach /
 * flea / bed bug) booked with visit 1 (owner rulings 2026-10-04). Pins: the
 * gate is the only switch; only package catalog rows qualify (by service_id,
 * else key snapshot — never a label); the
 * child shape (14 days exactly, no
 * weekend roll, confirmed, $0 included, both link columns, package source
 * marker, inherited tech/window/address); idempotency on a live child; the
 * savepoint posture (a failed child never fails the primary); the
 * eligibility refusals (holds, recurring, callbacks, chaining off visit 2,
 * terminal primaries).
 */
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/tech-visit-notifications', () => ({ notifyTechVisitChange: jest.fn() }));
jest.mock('../services/technician-eligibility', () => ({ assertAssignableTechnician: jest.fn(async () => true) }));
jest.mock('../services/scheduling/occupancy', () => ({
  findConflictingVisits: jest.fn(async () => []),
  fenceBookingDay: jest.fn(async () => ({ acquired: true, keys: [] })),
}));
// The arrival-window routing reader stands in for arrival-route's (read at call time).
jest.mock('../services/scheduling/arrival-route', () => ({
  arrivalWindowRoutingEnabled: () => process.env.GATE_ADMIN_ARRIVAL_WINDOWS === 'true',
  placeMovedVisit: jest.fn(async () => [1]),
}));
let mockCustomer;
jest.mock('../models/db', () => jest.fn(() => ({ where: () => ({ first: async () => mockCustomer }) })));
jest.mock('../services/admin-alert-compose', () => ({ ...jest.requireActual('../services/admin-alert-compose'), raiseAdminAlert: jest.fn(async () => ({ id: 'alert-1' })) }));
jest.mock('../services/booking/create-scheduled-service', () => ({
  createScheduledService: jest.fn(async ({ insertData, source }) => ({ id: 'child-1', ...insertData, source_action: source.sourceAction })),
}));

const { assertAssignableTechnician } = require('../services/technician-eligibility');
const { findConflictingVisits, fenceBookingDay } = require('../services/scheduling/occupancy');
const { raiseAdminAlert } = require('../services/admin-alert-compose');
const { createScheduledService } = require('../services/booking/create-scheduled-service');
const { placeMovedVisit } = require('../services/scheduling/arrival-route');
const logger = require('../services/logger');
const {
  ensurePackageFollowUpVisit, bookCleanoutFollowUpOnEstimateLink, bookFollowUpAfterEstimateLink, packageFollowUpDate, isPackageFollowUpServiceKey,
  PACKAGE_FOLLOWUP_SOURCE_ACTION, PACKAGE_FOLLOWUP_SERVICE_KEYS,
} = require('../services/package-followup-booking');

const ROACH = { id: 'svc-roach', service_key: 'cockroach_control', name: 'Cockroach Treatment Service', category: 'pest_control', follow_up_interval_days: 14, default_duration_minutes: 60 };
const FLEA = { id: 'svc-flea', service_key: 'flea_tick', name: 'Flea Elimination Package', category: 'specialty', follow_up_interval_days: null, default_duration_minutes: 90 };
const BEDBUG = { id: 'svc-bedbug', service_key: 'bed_bug_treatment', name: 'Bed Bug Treatment', category: 'specialty', follow_up_interval_days: 14, default_duration_minutes: 120 };
const PEST = { id: 'svc-pest', service_key: 'pest_general_quarterly', name: 'General Pest Control (Quarterly)', category: 'pest_control', follow_up_interval_days: null };
const COLS = Object.fromEntries(['followup_source_service_id', 'followup_included', 'parent_service_id', 'source_action', 'service_id', 'service_key_snapshot',
  'service_category_snapshot', 'payer_id', 'property_id', 'lat', 'lng', 'service_address_line1', 'service_address_city', 'zone', 'time_window', 'window_display',
  'estimated_duration_minutes', 'estimated_price', 'create_invoice_on_complete', 'booking_source'].map((c) => [c, {}]));

const PRIMARY = {
  id: 'visit-1', customer_id: 'cust-1', technician_id: 'tech-1', payer_id: 'payer-1', property_id: 'prop-1', lat: 27.4, lng: -82.5,
  service_address_line1: '1 Main St', service_address_city: 'Bradenton', zone: 'bradenton', time_window: 'morning',
  scheduled_date: '2026-10-05', window_start: '09:00:00', window_end: '10:00:00', window_display: '9:00 AM', estimated_duration_minutes: 75,
  service_type: 'Cockroach Treatment Service', service_id: 'svc-roach', status: 'pending', estimated_price: 239, booking_source: 'admin',
};

// Table-routed fake transaction: services (catalog lookups by id / key),
// scheduled_services (live-child lookup + columnInfo). trx.transaction runs
// the savepoint body on the same fake.
function fakeTrx({ catalog = [ROACH, FLEA, BEDBUG, PEST], existingChild = null, columnInfo = COLS, estimateData = null, otherVisits = [] } = {}) {
  const log = { lookups: [] };
  const trx = (table) => {
    let whereArg = null; let notIn = null; let keyIn = null; let nameEq = null;
    const chain = {
      where: (arg) => { whereArg = { ...(whereArg || {}), ...arg }; return chain; },
      whereIn: (col, vals) => { keyIn = vals; return chain; },
      whereRaw: (sql, bindings) => { if (/lower\(trim\(name\)\)/.test(sql)) [nameEq] = bindings; return chain; },
      whereNotIn: (col, vals) => { notIn = { col, vals }; return chain; },
      whereNot: () => chain,
      first: async () => {
        log.lookups.push({ table, where: whereArg, notIn });
        if (table === 'services') return catalog.find((r) => r.id === whereArg.id) || null;
        if (table === 'scheduled_services') return existingChild;
        if (table === 'estimates') return { estimate_data: estimateData };
        return null;
      },
      select: async () => {
        log.lookups.push({ table, where: whereArg });
        if (table === 'services' && keyIn) return catalog.filter((r) => keyIn.includes(r.service_key) && r.name.trim().toLowerCase() === nameEq);
        if (table === 'services') return catalog.filter((r) => r.service_key === whereArg.service_key);
        if (table === 'scheduled_services') return otherVisits;
        return [];
      },
      columnInfo: async () => columnInfo,
    };
    return chain;
  };
  trx.isTransaction = true;
  trx.transaction = async (fn) => fn(trx);
  return { trx, log };
}

const prior = process.env.GATE_PACKAGE_FOLLOWUP_AUTOBOOK;
beforeEach(() => {
  process.env.GATE_PACKAGE_FOLLOWUP_AUTOBOOK = 'true';
  jest.clearAllMocks();
  createScheduledService.mockImplementation(async ({ insertData, source }) => ({ id: 'child-1', ...insertData, source_action: source.sourceAction }));
  assertAssignableTechnician.mockResolvedValue(true);
  findConflictingVisits.mockResolvedValue([]);
  fenceBookingDay.mockResolvedValue({ acquired: true, keys: [] });
});
afterAll(() => {
  if (prior === undefined) delete process.env.GATE_PACKAGE_FOLLOWUP_AUTOBOOK;
  else process.env.GATE_PACKAGE_FOLLOWUP_AUTOBOOK = prior;
});

describe('scope + date math', () => {
  test('owner scope is exactly the two-treatment package set; a German roach cleanout is never one by its key alone', () => {
    expect([...PACKAGE_FOLLOWUP_SERVICE_KEYS].sort()).toEqual([...require('../services/typed-followup-obligation').TWO_TREATMENT_PACKAGE_KEYS].sort());
    expect(isPackageFollowUpServiceKey('german_roach')).toBe(false);
    expect(isPackageFollowUpServiceKey('pest_general_quarterly')).toBe(false);
    expect(isPackageFollowUpServiceKey(undefined)).toBe(false);
  });

  test('visit 2 is exactly interval days later — no weekend roll (owner), ET calendar days across DST', () => {
    expect(packageFollowUpDate('2026-10-05', 14)).toBe('2026-10-19');
    // 2026-10-24 (Sat) + 14 = Sat 2026-11-07, left on the weekend as ruled.
    expect(packageFollowUpDate('2026-10-24', 14)).toBe('2026-11-07');
    // Across the Nov 1 2026 DST fall-back the day count still holds.
    expect(packageFollowUpDate('2026-10-25', 14)).toBe('2026-11-08');
    // Unset / non-positive interval → 14.
    expect(packageFollowUpDate('2026-10-05', null)).toBe('2026-10-19');
    expect(packageFollowUpDate('2026-10-05', 0)).toBe('2026-10-19');
    // pg `date` hydration (JS Date at local midnight) recovers the calendar day.
    expect(packageFollowUpDate(new Date(2026, 9, 5), 14)).toBe('2026-10-19');
    expect(packageFollowUpDate('not-a-date', 14)).toBeNull();
  });
});

describe('mirrorPrimaryAddressOntoPackageChildren (estimate accept stamps visit 1 after the booking)', () => {
  const { mirrorPrimaryAddressOntoPackageChildren } = require('../services/package-followup-booking');
  test('copies visit 1 property + address onto its package child, gate on or off', async () => {
    const database = { raw: jest.fn(async () => ({ rowCount: 1 })) };
    expect(await mirrorPrimaryAddressOntoPackageChildren({ database, estimateId: 'est-1' })).toBe(1);
    const [sql, bindings] = database.raw.mock.calls[0];
    expect(bindings).toEqual([PACKAGE_FOLLOWUP_SOURCE_ACTION, 'est-1']);
    expect(sql).toMatch(/c\.parent_service_id = p\.id/);
    // Any difference from the parent's stamp is mirrored, not only an empty child (codex #5896 r3 P1).
    expect(sql).toMatch(/c\.property_id IS DISTINCT FROM p\.property_id/);
    expect(sql).toMatch(/c\.service_address_line1 IS DISTINCT FROM p\.service_address_line1/);
    expect(sql).toMatch(/c\.lat IS DISTINCT FROM p\.lat/);
    expect(sql).toMatch(/p\.source_estimate_id = \?/);
    database.raw.mockRejectedValueOnce(new Error('boom'));
    expect(await mirrorPrimaryAddressOntoPackageChildren({ database, estimateId: 'est-1' })).toBe(0);
    // Gate off still repairs children booked while it was on.
    delete process.env.GATE_PACKAGE_FOLLOWUP_AUTOBOOK;
    database.raw.mockClear();
    expect(await mirrorPrimaryAddressOntoPackageChildren({ database, estimateId: 'est-1' })).toBe(1);
  });
});

describe('hasLivePackageChild (Intelligence Bar move refusal)', () => {
  const { hasLivePackageChild } = require('../services/package-followup-booking');
  test('true only when a live package child hangs off one of the ids', async () => {
    const calls = [];
    const conn = () => {
      const q = { whereIn: (c, v) => { calls.push([c, v]); return q; }, where: (o) => { calls.push(o); return q; }, first: async () => ({ id: 'child' }) };
      return q;
    };
    expect(await hasLivePackageChild(conn, ['p1', null])).toBe(true);
    expect(calls).toEqual([['parent_service_id', ['p1']], { source_action: PACKAGE_FOLLOWUP_SOURCE_ACTION }, ['status', ['pending', 'confirmed', 'rescheduled']]]);
    expect(await hasLivePackageChild(conn, [])).toBe(false);
  });
});

describe('assertNoLivePackageChildLocked (IB move, atomic with the write)', () => {
  const { assertNoLivePackageChildLocked } = require('../services/package-followup-booking');
  test('locks the parent rows FOR UPDATE, then refuses with PACKAGE_CHILD_PRESENT when a child exists', async () => {
    const order = [];
    const mk = (child) => () => {
      const q = {
        whereIn: () => q, where: () => q, orderBy: () => q,
        forUpdate: () => { order.push('lock'); return q; },
        select: async () => { order.push('select'); return []; },
        first: async () => { order.push('recheck'); return child; },
      };
      return q;
    };
    await expect(assertNoLivePackageChildLocked(mk({ id: 'c' }), ['p1'], 'refused')).rejects.toMatchObject({ code: 'PACKAGE_CHILD_PRESENT', statusCode: 409, message: 'refused' });
    expect(order).toEqual(['lock', 'select', 'recheck']);
    await expect(assertNoLivePackageChildLocked(mk(null), ['p1'], 'refused')).resolves.toBeUndefined();
  });
});

describe('ensurePackageFollowUpVisit', () => {
  test('gate off: nothing is read, nothing is booked', async () => {
    delete process.env.GATE_PACKAGE_FOLLOWUP_AUTOBOOK;
    const { trx, log } = fakeTrx();
    expect(await ensurePackageFollowUpVisit({ trx, primary: PRIMARY })).toBeNull();
    expect(log.lookups).toEqual([]);
    expect(createScheduledService).not.toHaveBeenCalled();
  });

  test('cockroach visit 1 books a confirmed, $0 included visit 2 two weeks out through the booking contract', async () => {
    const { trx } = fakeTrx();
    const child = await ensurePackageFollowUpVisit({ trx, primary: PRIMARY, cols: COLS });
    expect(child).toMatchObject({ id: 'child-1' });
    expect(createScheduledService).toHaveBeenCalledTimes(1);
    const [{ trx: usedTrx, insertData, cols, source }] = createScheduledService.mock.calls[0];
    expect(usedTrx).toBe(trx);
    expect(cols).toBe(COLS);
    expect(source).toEqual({ sourceAction: PACKAGE_FOLLOWUP_SOURCE_ACTION });
    expect(PACKAGE_FOLLOWUP_SOURCE_ACTION.length).toBeLessThanOrEqual(30); // varchar(30)
    expect(insertData).toMatchObject({
      customer_id: 'cust-1',
      technician_id: 'tech-1',
      scheduled_date: '2026-10-19',
      window_start: '09:00',
      window_end: '09:30',
      window_display: '9:00 AM',
      service_type: 'Cockroach Treatment Service',
      service_id: 'svc-roach',
      service_key_snapshot: 'cockroach_control',
      service_category_snapshot: 'pest_control',
      status: 'confirmed',
      customer_confirmed: false,
      is_recurring: false,
      parent_service_id: 'visit-1',
      followup_source_service_id: 'visit-1',
      followup_included: true,
      estimated_price: 0,
      create_invoice_on_complete: false,
      payer_id: 'payer-1',
      property_id: 'prop-1',
      lat: 27.4,
      lng: -82.5,
      service_address_line1: '1 Main St',
      zone: 'bradenton',
      time_window: 'morning',
      estimated_duration_minutes: 30,
      booking_source: 'admin',
    });
    expect(insertData.confirmed_at).toBeInstanceOf(Date);
    expect(insertData.notes).toMatch(/Treatment 2 of 2/);
    expect(insertData.source_estimate_id).toBeUndefined(); // never correlates as an accept retry
    // workDays and `hours` (GATE_TECH_SHIFT_HOURS): visit 2 uses the calibrated 30m follow-up block (09:00 to 09:30).
    expect(assertAssignableTechnician).toHaveBeenCalledWith('tech-1', { conn: trx, date: '2026-10-19', workDays: true, hours: { startMin: 540, endMin: 570 } });
    expect(raiseAdminAlert).not.toHaveBeenCalled();
  });

  describe('a German roach cleanout', () => {
    const GERMAN = { id: 'svc-german', service_key: 'german_roach', name: 'German Roach Cleanout Service', category: 'pest_control', follow_up_interval_days: null, default_duration_minutes: 45 };
    const german = { ...PRIMARY, service_id: 'svc-german', service_type: GERMAN.name, estimated_price: 350, source_estimate_id: 'est-1' };
    const quoted = (visits, opts) => fakeTrx({ catalog: [GERMAN], estimateData: { result: { oneTime: { specItems: [{ service: 'german_roach', price: 350, visits }] } } }, ...opts }).trx;

    test('sold as two visits on its estimate books one $0 visit 2, once', async () => {
      await ensurePackageFollowUpVisit({ trx: quoted(2), primary: german, cols: COLS });
      expect(createScheduledService).toHaveBeenCalledTimes(1);
      expect(createScheduledService.mock.calls[0][0].insertData).toMatchObject({
        scheduled_date: '2026-10-19', service_key_snapshot: 'german_roach', estimated_price: 0, followup_included: true,
        followup_source_service_id: 'visit-1', create_invoice_on_complete: false,
      });
      await ensurePackageFollowUpVisit({ trx: quoted(2, { existingChild: { id: 'child-1', status: 'confirmed' } }), primary: german, cols: COLS });
      expect(createScheduledService).toHaveBeenCalledTimes(1);
    });

    test('an older 3-visit quote, or a visit with no quote, books none', async () => {
      expect(await ensurePackageFollowUpVisit({ trx: quoted(3), primary: german, cols: COLS })).toBeNull();
      expect(await ensurePackageFollowUpVisit({ trx: quoted(2), primary: { ...german, source_estimate_id: null }, cols: COLS })).toBeNull();
      expect(createScheduledService).not.toHaveBeenCalled();
      expect(raiseAdminAlert).not.toHaveBeenCalled();
    });

    test('a visit linked to its estimate only after it was booked is asked again, and never beside a visit 2 booked by hand', async () => {
      expect(await ensurePackageFollowUpVisit({ trx: quoted(2), primary: { ...german, source_estimate_id: null }, cols: COLS })).toBeNull();
      await bookCleanoutFollowUpOnEstimateLink({ trx: quoted(2), primary: german });
      expect(createScheduledService).toHaveBeenCalledTimes(1);
      const home = { ...german, property_id: 'home-1', service_address_line1: '1 Sample St' };
      for (const byHand of [{ property_id: 'home-1' }, { property_id: null, service_address_line1: '1 sample st ' }, {}]) {
        raiseAdminAlert.mockClear();
        await bookCleanoutFollowUpOnEstimateLink({ trx: quoted(2, { otherVisits: [byHand] }), primary: home });
        expect(raiseAdminAlert).toHaveBeenCalledTimes(1); // the office checks the one it finds
      }
      await bookCleanoutFollowUpOnEstimateLink({ trx: fakeTrx().trx, primary: PRIMARY }); // another package: got its own with visit 1
      expect(createScheduledService).toHaveBeenCalledTimes(1);
      const elsewhere = [{ property_id: 'home-2', service_address_line1: '1 Sample St' }, { property_id: null, service_address_line1: '2 Sample St' }];
      await bookCleanoutFollowUpOnEstimateLink({ trx: quoted(2, { otherVisits: elsewhere }), primary: home });
      expect(createScheduledService).toHaveBeenCalledTimes(2);
    });

    test('a check that fails books nothing and asks the office', async () => {
      const trx = quoted(2);
      const broken = Object.assign((table) => {
        const chain = trx(table);
        return table === 'scheduled_services' ? { ...chain, where: () => { throw new Error('db down'); } } : chain;
      }, { transaction: async (fn) => fn(broken) });
      expect(await bookCleanoutFollowUpOnEstimateLink({ trx: broken, primary: german })).toBeNull();
      expect(createScheduledService).not.toHaveBeenCalled();
      expect(raiseAdminAlert).toHaveBeenCalledTimes(1);
    });

    test('the late link reads visit 1 under a lock, and every late link asks', async () => {
      const forUpdate = jest.fn(() => ({ first: async () => german }));
      const trx = quoted(2);
      const locked = Object.assign((table) => {
        const chain = trx(table);
        return table === 'scheduled_services' ? { ...chain, where: (arg) => (arg.id === german.id ? { forUpdate } : chain.where(arg)) } : chain;
      }, { transaction: async (fn) => fn(locked) });
      await bookFollowUpAfterEstimateLink(locked, german.id);
      expect(forUpdate).toHaveBeenCalledTimes(1);
      expect(createScheduledService).toHaveBeenCalledTimes(1);
      expect(await bookFollowUpAfterEstimateLink({ transaction: async () => { throw new Error('db down'); } }, german.id)).toBeNull();
      const route = (name) => require('fs').readFileSync(require.resolve(`../routes/${name}`), 'utf8');
      expect(route('admin-schedule')).toMatch(/onlyServiceIds: createdAppointments\.map\(\(a\) => a\.id\),\s+\}\);\s+await require\('\.\.\/services\/package-followup-booking'\)\.bookFollowUpAfterEstimateLink\(db, svc\.id\);/);
      expect(route('estimate-public')).toContain('bookCleanoutFollowUpOnEstimateLink({ trx, primary: { ...lockedAdoptRow, ...updates } })');
    });

    test('a visit 2 that fails to book tells the office; the other packages keep their closeout reminder', async () => {
      createScheduledService.mockRejectedValue(new Error('insert failed'));
      expect(await ensurePackageFollowUpVisit({ trx: quoted(2), primary: german, cols: COLS })).toBeNull();
      expect(raiseAdminAlert).toHaveBeenCalledTimes(1);
      expect(raiseAdminAlert).toHaveBeenCalledWith('schedule_conflict', expect.objectContaining({
        severity: 'needs-you', subject: { type: 'visit', id: 'visit-1' }, doneWhen: 'visit_booked',
      }), expect.objectContaining({ dedupeKey: 'package_followup_unbooked:visit-1' }));
      expect(await ensurePackageFollowUpVisit({ trx: fakeTrx().trx, primary: PRIMARY, cols: COLS })).toBeNull();
      expect(raiseAdminAlert).toHaveBeenCalledTimes(1);
    });
  });

  // The block is the calibrated follow-up duration on visit 2 (30m for cockroach/flea/bed bug, 20m for vehicle roach).
  test.each([
    ['cockroach follow-up (30m) recomputes window_end to 09:30', { window_end: '10:30:00' }, { startMin: 540, endMin: 570 }],
    ['cockroach follow-up (30m) when primary has no stored end', { window_end: null }, { startMin: 540, endMin: 570 }],
    ['flea follow-up (30m) when primary has no stored end or duration', { window_end: null, estimated_duration_minutes: null, service_id: null, service_key_snapshot: 'flea_tick', service_type: 'Flea Elimination Package' }, { startMin: 540, endMin: 570 }],
  ])('GATE_TECH_SHIFT_HOURS: the technician check gets the block visit 2 will carry, from %s', async (_case, patch, hours) => {
    const { trx } = fakeTrx();
    await ensurePackageFollowUpVisit({ trx, primary: { ...PRIMARY, ...patch }, cols: COLS });
    expect(assertAssignableTechnician).toHaveBeenCalledWith('tech-1', expect.objectContaining({ hours }));
  });

  test('flea and vehicle roach follow-ups apply Dec 8 follow-up durations (30m flea, 20m vehicle roach) and matching window_end', async () => {
    const { trx } = fakeTrx();
    const fleaPrimary = { ...PRIMARY, service_id: null, service_key_snapshot: 'flea_tick', service_type: 'Flea Elimination Package', estimated_duration_minutes: null };
    await ensurePackageFollowUpVisit({ trx, primary: fleaPrimary, cols: COLS });
    expect(createScheduledService.mock.calls[0][0].insertData).toMatchObject({
      scheduled_date: '2026-10-19', service_id: 'svc-flea', service_key_snapshot: 'flea_tick', estimated_duration_minutes: 30, window_end: '09:30',
    });

    createScheduledService.mockClear();
    const vehicleTrx = fakeTrx({
      catalog: [
        { id: 'svc-veh', service_key: 'vehicle_german_roach', name: 'Vehicle German Roach Treatment', category: 'pest_control', follow_up_interval_days: 14, default_duration_minutes: 30, is_active: true, is_archived: false },
      ],
    }).trx;
    await ensurePackageFollowUpVisit({
      trx: vehicleTrx,
      primary: { ...PRIMARY, service_id: 'svc-veh', service_key_snapshot: 'vehicle_german_roach', service_type: 'Vehicle German Roach Treatment', window_start: '09:00:00', window_end: '09:30:00', estimated_duration_minutes: 30 },
      cols: COLS,
    });
    expect(createScheduledService.mock.calls[0][0].insertData).toMatchObject({
      service_id: 'svc-veh', service_key_snapshot: 'vehicle_german_roach', estimated_duration_minutes: 20, window_end: '09:20',
    });
  });

  test('a non-package catalog row is a no-op — and the label is never consulted', async () => {
    const { trx } = fakeTrx();
    expect(await ensurePackageFollowUpVisit({ trx, primary: { ...PRIMARY, service_id: 'svc-pest' }, cols: COLS })).toBeNull();
    expect(await ensurePackageFollowUpVisit({ trx, primary: { ...PRIMARY, service_id: null, service_key_snapshot: 'pest_general_quarterly' }, cols: COLS })).toBeNull();
    // A label-only row (the /book funnel, availability.confirmBooking) names no catalog service.
    expect(await ensurePackageFollowUpVisit({ trx, primary: { ...PRIMARY, service_id: null, service_key_snapshot: null, service_type: 'Bed Bug Treatment' }, cols: COLS })).toBeNull();
    expect(createScheduledService).not.toHaveBeenCalled();
  });

  test('idempotent: a live child linked by followup_source_service_id is returned, not duplicated', async () => {
    const existing = { id: 'child-0', scheduled_date: '2026-10-19', status: 'confirmed', technician_id: 'tech-1' };
    const { trx, log } = fakeTrx({ existingChild: existing });
    expect(await ensurePackageFollowUpVisit({ trx, primary: PRIMARY, cols: COLS })).toBe(existing);
    expect(createScheduledService).not.toHaveBeenCalled();
    const lookups = log.lookups.filter((l) => l.table === 'scheduled_services');
    // First any prior child (the idempotency marker), then the live one.
    expect(lookups[0].where).toEqual({ followup_source_service_id: 'visit-1' });
    expect(lookups[0].notIn).toBeNull();
    expect(lookups[1].notIn).toEqual({ col: 'status', vals: ['cancelled', 'skipped', 'no_show'] });
  });

  test.each([
    ['slot hold (reservation_expires_at)', { reservation_expires_at: new Date() }],
    ['recurring parent', { is_recurring: true }],
    ['recurring child', { recurring_parent_id: 'series-1' }],
    ['re-service callback', { is_callback: true }],
    ['an included follow-up itself (visit 2 never chains a visit 3)', { followup_included: true }],
    ['a row already linked as a follow-up child', { followup_source_service_id: 'other' }],
    ['a row linked to a parent (manual Schedule follow-up)', { parent_service_id: 'other' }],
    ['completed primary', { status: 'completed' }],
    ['cancelled primary', { status: 'cancelled' }],
    ['no customer', { customer_id: null }],
    ['no date', { scheduled_date: null }],
  ])('refuses: %s', async (_label, patch) => {
    const { trx, log } = fakeTrx();
    expect(await ensurePackageFollowUpVisit({ trx, primary: { ...PRIMARY, ...patch }, cols: COLS })).toBeNull();
    expect(log.lookups).toEqual([]);
    expect(createScheduledService).not.toHaveBeenCalled();
  });

  test('a visit 2 retired on purpose is never replaced by a retry', async () => {
    const { trx } = fakeTrx({ existingChild: { id: 'child-old', status: 'cancelled' } });
    expect(await ensurePackageFollowUpVisit({ trx, primary: PRIMARY, cols: COLS })).toBeNull();
    expect(createScheduledService).not.toHaveBeenCalled();
  });

  test('an inherited technician no longer assignable lands visit 2 unassigned', async () => {
    assertAssignableTechnician.mockRejectedValueOnce(Object.assign(new Error('offboarded'), { code: 'TECH_NOT_ASSIGNABLE' }));
    const { trx } = fakeTrx();
    await ensurePackageFollowUpVisit({ trx, primary: PRIMARY, cols: COLS });
    expect(createScheduledService.mock.calls[0][0].insertData.technician_id).toBeNull();
  });

  test('a slot clash still books and rings a Schedule needs-you card for the office', async () => {
    findConflictingVisits.mockResolvedValueOnce([{ id: 'other-stop' }]);
    const { trx } = fakeTrx();
    const child = await ensurePackageFollowUpVisit({ trx, primary: PRIMARY, cols: COLS });
    expect(child.id).toBe('child-1');
    expect(findConflictingVisits).toHaveBeenCalledWith(expect.objectContaining({
      date: '2026-10-19', windowStart: '09:00', windowEnd: '09:30', technicianId: 'tech-1', excludeServiceIds: ['child-1'],
    }));
    expect(raiseAdminAlert).toHaveBeenCalledWith('schedule_conflict', expect.objectContaining({
      area: 'Schedule', severity: 'needs-you', who: 'person', subject: { type: 'visit', id: 'child-1' }, doneWhen: 'followup_respaced',
      link: '/admin/dispatch?tab=schedule&date=2026-10-19&appointment=child-1',
    }), expect.objectContaining({ dedupeKey: 'package_followup_overlap:child-1' }));
  });

  test('the overlap card waits for the outermost commit and is dropped on rollback (codex #5896 r1 P2)', async () => {
    findConflictingVisits.mockResolvedValue([{ id: 'other-stop' }]);
    let commit; let rollback;
    const committed = fakeTrx();
    committed.trx.executionPromise = new Promise((resolve) => { commit = resolve; });
    await ensurePackageFollowUpVisit({ trx: committed.trx, primary: PRIMARY, cols: COLS });
    expect(raiseAdminAlert).not.toHaveBeenCalled();
    commit();
    await new Promise((r) => setImmediate(r));
    expect(raiseAdminAlert).toHaveBeenCalledTimes(1);

    raiseAdminAlert.mockClear();
    const rolledBack = fakeTrx();
    rolledBack.trx.executionPromise = new Promise((_resolve, reject) => { rollback = reject; });
    await ensurePackageFollowUpVisit({ trx: rolledBack.trx, primary: PRIMARY, cols: COLS });
    rollback(new Error('outer rollback'));
    await new Promise((r) => setImmediate(r));
    expect(raiseAdminAlert).not.toHaveBeenCalled();
  });

  test('a failed overlap probe rolls back only its own savepoint: the child still books (codex #5896 r1 P1)', async () => {
    findConflictingVisits.mockRejectedValueOnce(new Error('probe statement failed'));
    const { trx } = fakeTrx();
    let savepoints = 0;
    const inner = trx.transaction;
    trx.transaction = async (fn) => { savepoints += 1; return inner(fn); };
    const child = await ensurePackageFollowUpVisit({ trx, primary: PRIMARY, cols: COLS });
    expect(child.id).toBe('child-1');
    // One savepoint for the child, one for the day fence, one confining the probe.
    expect(savepoints).toBe(3);
    expect(raiseAdminAlert).not.toHaveBeenCalled();
  });

  test('the child day is fenced before the insert; a missed fence still books and raises the card', async () => {
    const { trx } = fakeTrx();
    await ensurePackageFollowUpVisit({ trx, primary: PRIMARY, cols: COLS });
    expect(fenceBookingDay).toHaveBeenCalledWith(expect.anything(), { date: '2026-10-19', techId: 'tech-1' });
    expect(fenceBookingDay.mock.invocationCallOrder[0]).toBeLessThan(createScheduledService.mock.invocationCallOrder[0]);
    expect(raiseAdminAlert).not.toHaveBeenCalled();

    fenceBookingDay.mockResolvedValueOnce({ acquired: false, keys: [], reason: 'timeout' });
    mockCustomer = { first_name: 'Pat', last_name: 'Example' };
    const child = await ensurePackageFollowUpVisit({ trx, primary: PRIMARY, cols: COLS });
    expect(child.id).toBe('child-1');
    expect(raiseAdminAlert).toHaveBeenCalledWith('schedule_conflict', expect.objectContaining({ action: 'Pat Example: visit 2 slot was not checked' }), expect.anything());
  });

  test('a failed child write never fails the primary: logged, null, savepoint rolled back', async () => {
    createScheduledService.mockRejectedValueOnce(new Error('boom'));
    const { trx } = fakeTrx();
    await expect(ensurePackageFollowUpVisit({ trx, primary: PRIMARY, cols: COLS })).resolves.toBeNull();
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('primary booking kept'));
  });

  test('losing the one-live-child race (23505) returns the winner', async () => {
    const winner = { id: 'child-w', status: 'confirmed' };
    createScheduledService.mockRejectedValueOnce(Object.assign(new Error('dup'), { code: '23505' }));
    const { trx } = fakeTrx();
    let calls = 0;
    const outer = Object.assign((table) => {
      const chain = { where: () => chain, whereNotIn: () => chain, first: async () => { calls += 1; return table === 'scheduled_services' ? winner : null; } };
      return chain;
    }, { isTransaction: true, transaction: async (fn) => fn(trx) });
    expect(await ensurePackageFollowUpVisit({ trx: outer, primary: PRIMARY, cols: COLS })).toBe(winner);
    expect(calls).toBe(1);
  });

  test('missing link columns (pre-migration schema) → skip with a warning, never a bare insert', async () => {
    const { trx } = fakeTrx({ columnInfo: { source_action: {} } });
    expect(await ensurePackageFollowUpVisit({ trx, primary: PRIMARY })).toBeNull();
    expect(createScheduledService).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('link columns'));
  });
});

describe('route check on saves (owner 2026-10-29, Route Check Everywhere 2b)', () => {
  afterEach(() => { delete process.env.GATE_ADMIN_ARRIVAL_WINDOWS; });

  test('arrival-window routing off (unset): no placement, same child', async () => {
    const { trx } = fakeTrx();
    expect(await ensurePackageFollowUpVisit({ trx, primary: PRIMARY, cols: COLS })).toMatchObject({ id: 'child-1' });
    expect(placeMovedVisit).not.toHaveBeenCalled();
  });

  test('visit 2 is placed once, on the booking transaction, after its insert, with its source', async () => {
    process.env.GATE_ADMIN_ARRIVAL_WINDOWS = 'true';
    const { trx } = fakeTrx();
    expect(trx.isTransaction).toBe(true);
    await ensurePackageFollowUpVisit({ trx, primary: PRIMARY, cols: COLS });
    expect(placeMovedVisit).toHaveBeenCalledTimes(1);
    expect(placeMovedVisit).toHaveBeenCalledWith(trx, { serviceId: 'child-1', staffSave: true, source: 'package_followup' });
    expect(createScheduledService.mock.invocationCallOrder[0]).toBeLessThan(placeMovedVisit.mock.invocationCallOrder[0]);
  });

  test('a throwing placement: the child still books and the primary is untouched', async () => {
    process.env.GATE_ADMIN_ARRIVAL_WINDOWS = 'true';
    placeMovedVisit.mockRejectedValueOnce(new Error('route boom'));
    const { trx } = fakeTrx();
    expect(await ensurePackageFollowUpVisit({ trx, primary: PRIMARY, cols: COLS })).toMatchObject({ id: 'child-1' });
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('route boom'));
    expect(logger.error).not.toHaveBeenCalled();
  });

  test('an existing live child is returned as before and not placed again', async () => {
    process.env.GATE_ADMIN_ARRIVAL_WINDOWS = 'true';
    const { trx } = fakeTrx({ existingChild: { id: 'child-old', status: 'confirmed' } });
    await ensurePackageFollowUpVisit({ trx, primary: PRIMARY, cols: COLS });
    expect(placeMovedVisit).not.toHaveBeenCalled();
  });
});
