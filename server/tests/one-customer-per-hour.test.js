/**
 * One customer per hour (owner 2026-12-24, "ok do it"): the night scheduler never puts two customers in one hour, and
 * leaves alone an hour the office gave two. Synthetic customers, ids and places.
 */
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const RouteOptimizer = require('../services/route-optimizer');
const { isPersonPlacedVisit } = require('../services/auto-dispatch/eligibility');
const { currentConflict, farPairVerdict } = require('../services/auto-dispatch/current-conflict');
const { _internals: slots } = require('../services/auto-dispatch/candidate-slots');
const { planDay } = require('../services/day-replan/planner');
const { _internals: replan } = require('../services/day-replan');
const { _internals: replanApply } = require('../services/day-replan/apply');
const shared = require('../services/scheduling/shared-arrival-windows');

const { HQ } = RouteOptimizer;
const DAY = '2027-01-12';
const H = (h) => h * 60;
const hhmm = (h) => `${String(h).padStart(2, '0')}:00`;
const legMin = (a, b) => RouteOptimizer.fallbackLegMetrics(RouteOptimizer.haversine(a.lat, a.lng, b.lat, b.lng)).minutes;
const NEAR = { lat: 27.4989, lng: -82.5748 };
const FAR = { lat: 27.35, lng: -82.45 }; // about 13 miles away

const savedGate = process.env.GATE_SHARED_ARRIVAL_WINDOWS;
beforeEach(() => { process.env.GATE_SHARED_ARRIVAL_WINDOWS = 'true'; });
afterEach(() => { jest.restoreAllMocks(); });
afterAll(() => {
  if (savedGate === undefined) delete process.env.GATE_SHARED_ARRIVAL_WINDOWS;
  else process.env.GATE_SHARED_ARRIVAL_WINDOWS = savedGate;
});

const visit = (id, h, over = {}) => ({
  id, customer_id: `cust-${id}`, technician_id: 'tech-1', visit_id: null, status: 'confirmed', scheduled_date: DAY,
  window_start: `${hhmm(h)}:00`, window_end: `${hhmm(h + 1)}:00`, estimated_duration_minutes: 45, service_type: 'Quarterly Pest Control Service',
  service_id: null, is_recurring: true, auto_dispatch_locked: false, auto_dispatch_excluded: false, customer_asked_time: null,
  customer_asked_time_at: null, date_exception: false, date_exception_source: null, route_order: null, ...NEAR, ...over,
});
/** A reschedule_log row: `by` put visit `id` at hour `h` of DAY. */
const move = (id, h, by, over = {}) => ({
  scheduled_service_id: id, original_date: '2027-01-14', new_date: DAY, original_window: '13:00-14:00', new_window: `${hhmm(h)}-${hhmm(h + 1)}`,
  initiated_by: by, reason_code: by, created_at: '2027-01-02T09:10:00Z', ...over,
});

/** Visits, history and staff assignments in memory; `fail` names a table whose read throws. */
function fakeDb({ visits, log = [], assigned = [], fail = null }) {
  const tables = { scheduled_services: visits, reschedule_log: log, audit_log: assigned, auto_dispatch_audit_logs: [] };
  const conn = (table) => {
    let rows = [...(tables[table] || [])];
    const read = async () => { if (fail === table) throw new Error('connection reset'); return rows; };
    const q = {
      where(a, b, c) {
        if (typeof a === 'object') rows = rows.filter((r) => Object.entries(a).every(([k, v]) => String(r[k]) === String(v)));
        else if (c !== undefined) rows = rows.filter((r) => new Date(r[a]) > new Date(c));
        else rows = rows.filter((r) => String(r[a]) === String(b));
        return q;
      },
      whereNotNull(k) { rows = rows.filter((r) => r[k] != null); return q; },
      whereNull(k) { rows = rows.filter((r) => r[k.split('.').pop()] == null); return q; },
      whereNotIn(k, v) { rows = rows.filter((r) => !v.includes(r[k])); return q; },
      whereRaw(sql, bind) {
        if (/EXTRACT\(HOUR/.test(sql)) rows = rows.filter((r) => r.window_start && Number(r.window_start.slice(0, 2)) === bind[0]);
        else if (/created_at = \(SELECT max/.test(sql)) { const max = Math.max(...rows.map((r) => +new Date(r.created_at))); rows = rows.filter((r) => +new Date(r.created_at) === max); }
        return q;
      },
      orderBy: () => q, forShare: () => q, select: () => read(), first: async () => (await read())[0],
      then: (ok, no) => read().then(ok, no),
    };
    return q;
  };
  conn.raw = (sql) => ({ sql });
  return conn;
}

describe('an hour the office gave two customers is left alone', () => {
  const HELD = { placed: true, reason_code: 'OFFICE_SHARED_HOUR' };
  const nightPair = [move('a', 9, 'auto_dispatch'), move('b', 9, 'day_replan')];

  test('neither visit moves when the office moved one of them there, wherever the other came from', async () => {
    const visits = [visit('a', 9), visit('b', 9)];
    const db = fakeDb({ visits, log: [move('a', 9, 'admin'), move('b', 9, 'auto_dispatch')] });
    for (const v of visits) expect(await isPersonPlacedVisit(v, db)).toMatchObject(HELD);
  });

  test('a visit with no history was booked there by a person', async () => {
    const visits = [visit('a', 9), visit('b', 9)];
    const db = fakeDb({ visits, log: [move('a', 9, 'auto_dispatch')] });
    for (const v of visits) expect(await isPersonPlacedVisit(v, db)).toMatchObject(HELD);
  });

  test('far apart, with a third stop in the hour, and with the sharing gate off, it still stays', async () => {
    const visits = [visit('a', 9), visit('b', 9, FAR), visit('c', 9)];
    const db = fakeDb({ visits, log: [...nightPair, move('c', 9, 'admin')] });
    process.env.GATE_SHARED_ARRIVAL_WINDOWS = 'false';
    for (const v of visits) expect(await isPersonPlacedVisit(v, db)).toMatchObject(HELD);
  });

  test('it is seen inside the move transaction, when the office made the pair after the plan', async () => {
    const db = fakeDb({ visits: [visit('a', 9), visit('b', 9)], log: [move('a', 9, 'auto_dispatch'), move('b', 9, 'admin')] });
    expect(await isPersonPlacedVisit(visit('a', 9), db, { refresh: true })).toMatchObject(HELD);
  });

  test('a history that cannot be read counts as the office\'s, and marks the run degraded', async () => {
    for (const fail of ['reschedule_log', 'audit_log', 'scheduled_services']) {
      const db = fakeDb({ visits: [visit('a', 9), visit('b', 9)], log: nightPair, fail });
      expect(await isPersonPlacedVisit(visit('a', 9), db)).toMatchObject({ placed: true, degraded: true });
    }
  });

  test('a pair the night tools made may be separated', async () => {
    const visits = [visit('a', 9), visit('b', 9)];
    for (const v of visits) expect(await isPersonPlacedVisit(v, fakeDb({ visits, log: nightPair }))).toEqual({ placed: false });
  });

  test('a visit staff locked, or whose customer asked for the time, stays in a night-made pair', async () => {
    const visits = [visit('a', 9, { auto_dispatch_locked: true }), visit('b', 9, { customer_asked_time: true, customer_asked_time_at: '2027-01-03T00:00:00Z' })];
    const log = nightPair.map((r) => ({ ...r, after_intent: false }));
    expect(await isPersonPlacedVisit(visits[0], fakeDb({ visits, log }))).toMatchObject({ reason_code: 'MANUALLY_LOCKED' });
    expect(await isPersonPlacedVisit(visits[1], fakeDb({ visits, log }))).toMatchObject({ reason_code: 'CUSTOMER_ASKED_TIME' });
  });

  test('the office owns the slot again after it changed the hour by hand or gave the visit to another technician', async () => {
    const edited = [move('a', 11, 'auto_dispatch'), move('b', 9, 'auto_dispatch')];
    const visits = [visit('a', 9), visit('b', 9)];
    expect(await isPersonPlacedVisit(visits[1], fakeDb({ visits, log: edited }))).toMatchObject(HELD);
    const assigned = [{ id: 'x', resource_type: 'scheduled_service', resource_id: 'a', action: 'dispatch.technician_assigned', created_at: '2027-01-03T12:00:00Z' }];
    expect(await isPersonPlacedVisit(visits[1], fakeDb({ visits, log: nightPair, assigned }))).toMatchObject(HELD);
    // A staff save that kept the date and the start (a technician-only move) writes no placement, but it is theirs.
    const kept = move('a', 9, 'admin', { original_date: DAY, original_window: '09:00-10:00', created_at: '2027-01-03T12:00:00Z' });
    expect(await isPersonPlacedVisit(visits[1], fakeDb({ visits, log: [...nightPair, kept] }))).toMatchObject(HELD);
  });

  test('alone in its hour, beside the same customer, a cancelled visit or a visit on hold, a staff placement holds nothing', async () => {
    const own = visit('a', 9);
    const log = [move('a', 9, 'admin')];
    process.env.GATE_VISIT_HOLD = 'true';
    for (const other of [visit('b', 10), visit('b', 9, { customer_id: 'cust-a' }), visit('b', 9, { status: 'cancelled' }), visit('b', 9, { held_at: '2027-01-01' })]) {
      expect(await isPersonPlacedVisit(own, fakeDb({ visits: [own, other], log }))).toEqual({ placed: false });
    }
    delete process.env.GATE_VISIT_HOLD;
  });

  test('a customer\'s two visits beside another customer are held together, whichever of them the office placed', async () => {
    const visits = [visit('a1', 9, { customer_id: 'cust-a' }), visit('a2', 9, { customer_id: 'cust-a' }), visit('b', 9)];
    const db = fakeDb({ visits, log: [move('a1', 9, 'auto_dispatch'), move('a2', 9, 'admin'), move('b', 9, 'auto_dispatch')] });
    for (const v of visits) expect(await isPersonPlacedVisit(v, db)).toMatchObject(HELD);
  });

  test('in a two-way swap the partner that just took the hour is not a pair', async () => {
    const visits = [visit('a', 9), visit('b', 9)];
    const db = fakeDb({ visits, log: [move('a', 9, 'auto_dispatch')] });
    expect(await isPersonPlacedVisit(visits[1], db, { excludeIds: ['a'] })).toEqual({ placed: false });
  });

  test('the 4:40 re-plan and the booking make-room keep it, a day-only notice included', () => {
    const { fixedReason } = replan;
    const ctx = {
      dateStr: DAY, now: new Date('2027-01-05T12:00:00Z'), visitCounts: new Map(), customerCounts: new Map(), sent24: new Set(), toldLock: true,
      told: new Set(), personPlaced: new Set(), officeHour: new Set(['a']), dayTold: new Set(['a']), askRecorded: true, setTime: new Map([['a', null]]),
    };
    const row = visit('a', 9, { recurring_parent_id: 'p' });
    expect(fixedReason(row, ctx)).toBe('office_shared_hour');
    expect(fixedReason(row, { ...ctx, unifiedNightLocks: true })).toBe('office_shared_hour');
    expect(fixedReason(row, { ...ctx, officeHour: new Set() })).toBeNull();
  });
});

describe('a far pair in one hour', () => {
  const visits = [visit('a', 9), visit('b', 9, FAR)];
  async function conflictOf({ log, fits }) {
    const db = fakeDb({ visits, log });
    jest.spyOn(require('../services/scheduling/blackout-dates'), 'isBlackoutDate').mockResolvedValue(false);
    jest.spyOn(require('../services/rebooker'), 'probeMoveConflicts').mockResolvedValue({ rows: visits });
    jest.spyOn(shared, 'verifyTechDaySharedHour').mockResolvedValue({ ok: false, reason: 'shared_pair_too_far' });
    jest.spyOn(shared, 'verifyTechDaySharedHours').mockResolvedValue({ fits });
    jest.spyOn(shared, 'loadTechDayForSharedCheck').mockResolvedValue({ stops: visits, blockedIntervals: [] });
    const conn = (table) => (table === 'property_preferences' ? { where: () => ({ first: async () => null }) } : db(table));
    return currentConflict(visits[0], { db: conn, conflictMoves: true }, new Set(['a']));
  }

  test('the office made is no conflict while the day fits, and is reported but never forced when it does not', async () => {
    const log = [move('a', 9, 'admin'), move('b', 9, 'auto_dispatch')];
    expect(await conflictOf({ log, fits: true })).toBeNull();
    expect(await conflictOf({ log, fits: false })).toMatchObject({ kind: 'overlap', with: ['b'], alertOnly: true });
  });

  test('of one customer\'s two homes, put there by the office, only alerts; the night tools may clear their own', async () => {
    const homes = [visit('a', 9, { customer_id: 'one' }), visit('b', 9, { customer_id: 'one', ...FAR })];
    jest.spyOn(shared, 'verifyTechDaySharedHours').mockResolvedValue({ fits: false });
    expect(await farPairVerdict(fakeDb({ visits: homes, log: [move('a', 9, 'admin')] }), homes[0], DAY)).toEqual({ office: true, fits: false });
    const night = [move('a', 9, 'auto_dispatch'), move('b', 9, 'day_replan')];
    expect(await farPairVerdict(fakeDb({ visits: homes, log: night }), homes[0], DAY)).toEqual({ office: false, fits: false });
  });

  test('the nightly email drops an office pair for its distance only, never an hour that holds a third property', async () => {
    const { findScheduledOverlaps, verifyDbSharedOverlapCandidates } = require('../services/auto-dispatch/nightly-audit-overlaps');
    const faults = async (stops) => {
      jest.spyOn(shared, 'loadTechDayForSharedCheck').mockResolvedValue({ stops, blockedIntervals: [] });
      jest.spyOn(shared, 'verifyTechDaySharedHours').mockResolvedValue({ fits: true });
      const db = fakeDb({ visits: stops, log: [move('a', 9, 'admin')] });
      const rows = await verifyDbSharedOverlapCandidates(db, findScheduledOverlaps(stops, { deferRouteCheck: true }));
      return rows.filter((r) => r.physical_hour_ok === false).length;
    };
    const place = (line1) => ({ service_address_line1: line1, service_address_city: 'Bradenton', service_address_zip: '34205' });
    const pair = [visit('a', 9, place('1 Test Ln')), visit('b', 9, { ...FAR, ...place('2 Test Ln') })];
    expect(await faults(pair)).toBe(0);
    // One customer's two properties with one fallback address are two stops, so the hour holds three.
    const homes = ['p1', 'p2'].map((property_id, i) => visit(i ? 'a2' : 'a', 9, { customer_id: 'one', property_id, ...place('1 Test Ln') }));
    expect(await faults([...homes, pair[1]])).toBeGreaterThan(0);
    expect(await farPairVerdict(fakeDb({ visits: homes, log: [move('a', 9, 'admin')] }), homes[0], DAY)).toEqual({ office: true, fits: false });
    // An unassigned visit in the hour, or a long job running into it, is still a fault, and so is the pair.
    expect(await faults([...pair, visit('u', 9, { technician_id: null, ...place('3 Test Ln') })])).toBeGreaterThan(2);
    expect(await faults([...pair, visit('long', 8, { window_end: '10:00:00', estimated_duration_minutes: 120, ...place('3 Test Ln') })])).toBeGreaterThan(2);
  });

  test('the office made still alerts when the technician would be back after the day\'s end', async () => {
    const day = (h) => [visit('a', h), visit('b', h, FAR)];
    const fits = async (h) => {
      const stops = day(h);
      const verify = jest.spyOn(shared, 'verifyTechDaySharedHours').mockImplementation(async (_db, cfg) => shared.routeFitsSharedHour({
        stops, maxPairMiles: cfg.maxPairMiles, allowEqualHourPermutations: true, returnByMin: cfg.enforceReturnBySix ? H(18) : null,
      }));
      jest.spyOn(shared, 'loadTechDayForSharedCheck').mockResolvedValue({ stops, blockedIntervals: [] });
      const out = await farPairVerdict(fakeDb({ visits: stops, log: [move('a', h, 'admin')] }), stops[0], DAY);
      verify.mockRestore();
      return out;
    };
    expect(await fits(9)).toEqual({ office: true, fits: true });
    expect(await fits(17)).toEqual({ office: true, fits: false });
  });

  test('the night tools made is a conflict they may clear', async () => {
    const conflict = await conflictOf({ log: [move('a', 9, 'auto_dispatch'), move('b', 9, 'day_replan')], fits: true });
    expect(conflict).toMatchObject({ kind: 'overlap', with: ['b'] });
    expect(conflict.alertOnly).toBeUndefined();
  });
});

describe('the night tools never put two customers in one hour', () => {
  const stop = (id, h, over = {}) => ({
    id, ...NEAR, slotStartMin: H(h), slotWidthMin: 60, workMin: 30, storedMin: 30, movable: true, shareable: true, pref: null, customerId: `cust-${id}`, ...over,
  });
  const plan = (stops) => planDay({ stops, origin: HQ, departureMin: H(8), legMin, options: { maxPerHour: 2, closeMin: H(18), minSavingMin: 0 } });
  const hoursOf = (best) => Object.fromEntries(Object.entries(best.slots).map(([id, min]) => [id, min / 60]));

  test('the re-plan keeps stops of different customers in different hours', () => {
    const { best } = plan([stop('a', 8), stop('b', 11), stop('c', 14), stop('d', 16)]);
    expect(new Set(Object.values(best.slots)).size).toBe(4);
  });

  test('the re-plan leaves a day that already holds a pair plannable, and adds nobody to the hour', () => {
    const { best } = plan([stop('a', 9, { movable: false }), stop('b', 9, { movable: false }), stop('c', 15)]);
    expect(hoursOf(best)).toMatchObject({ a: 9, b: 9 });
    expect(hoursOf(best).c).not.toBe(9);
  });

  test('one customer\'s two homes may still share an hour', () => {
    const near = { lat: NEAR.lat + 0.004, lng: NEAR.lng };
    const { best } = plan([stop('a', 8, { customerId: 'same' }), stop('b', 9, { ...near, customerId: 'same' })]);
    expect(new Set(Object.values(best.slots)).size).toBe(1);
  });

  const occupied = (customer) => [{ id: 'a', technician_id: 'tech-1', customer_id: customer, startMin: H(9), endMin: H(10), visit_id: null, reservation_expires_at: null, _interview: false }];
  const ctxFor = (service, day) => ({
    service, geo: NEAR, cand: { technician_id: 'tech-1', date: DAY, start_time: '09:00', end_time: '10:00' }, dayStopList: day, home: HQ, departureMin: H(8), role: 'technician', shift: null,
  });
  const at9 = { windows: [{ start: '09:00', end: '10:00' }] };

  test('the 4:10 run reads an hour another customer holds as taken, the same customer\'s other home as free', () => {
    const moving = visit('b', 11, { service_address_line1: '20 Sample Way' });
    expect(slots.slotTaken(at9, occupied('cust-a'), ctxFor(moving, [visit('a', 9)]))).toBe(true);
    const sibling = visit('a', 9, { customer_id: 'cust-b', service_address_line1: '10 Sample Way' });
    expect(slots.slotTaken(at9, occupied('cust-b'), ctxFor(moving, [sibling]))).toBe(false);
  });

  test('a re-plan or repack write is refused when it lands on another customer\'s hour', async () => {
    const day = [visit('a', 9, { route_order: 1 }), visit('b', 9, { route_order: 2 })];
    const findConflicts = jest.fn(async () => [day[0]]);
    const deps = { findConflicts, occupancyExcludeStatuses: [], loadDayRows: async () => day, now: () => new Date('2027-01-05T12:00:00Z') };
    const opts = {
      dateStr: DAY, techId: 'tech-1', written: [{ id: 'b', customer_id: 'cust-b', visit_id: null, start: '09:00', end: '10:00' }],
      route: { order: ['a', 'b'] }, fresh: { origin: HQ }, env: { departureMin: H(8) },
    };
    await expect(replanApply.assertNoClash({}, deps, opts)).rejects.toMatchObject({ code: 'SLOT_TAKEN' });
    findConflicts.mockResolvedValue([{ ...day[0], customer_id: 'cust-b' }]);
    await expect(replanApply.assertNoClash({}, deps, opts)).resolves.toBeUndefined();
  });
});
