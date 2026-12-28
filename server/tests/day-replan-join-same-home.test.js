'use strict';

/**
 * GATE_DAY_REPLAN_JOIN_SAME_HOME (owner 2026-12-28, "build the same-day bunching"): the night re-plan puts one
 * customer's split same-home visits back to back. The real planner, runner and writer over an in-memory schedule;
 * synthetic rows only.
 */
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/route-reorder', () => ({ _internals: { LIVE_HOLD_SQL: '(live-hold)' }, CUSTOMER_PREMISE_ALIASES: [] }));
jest.mock('../services/auto-dispatch/preferences', () => ({ getCustomerSchedulingPreferences: jest.fn() }));
jest.mock('../services/scheduling/occupancy', () => ({ techScopedConfirmActive: jest.fn(() => false) }));
jest.mock('../services/auto-dispatch/candidate-slots', () => ({ DAY_OPEN: 8 * 60, DAY_CLOSE: 17 * 60 }));
jest.mock('../services/auto-dispatch/apply', () => { throw new Error('the night writer must not be loaded here'); });
jest.mock('../services/rebooker', () => { throw new Error('the rebooker must not be loaded here'); });

const logger = require('../services/logger');
const { getCustomerSchedulingPreferences } = require('../services/auto-dispatch/preferences');
const { planDay, evaluateVerdict } = require('../services/day-replan/planner');
const { countSplitStays, withHomeKeys } = require('../services/day-replan/same-home');
const { runDayReplanIfEnabled } = require('../services/day-replan');
const { dayReplanJoinSameHomeLive } = require('../config/feature-gates');
const { makeDb, row, makeApplyDeps, HQ } = require('./helpers/day-replan-db');

const NOW = new Date('2026-11-03T12:00:00Z'); // 07:00 ET
const H = (h) => h * 60;
const savedEnv = { ...process.env };

const HOME = {
  customer_id: 'cust-home', service_address_line1: '1 Home Ln', customer_address_line1: '1 Home Ln',
};
/** Home at 8 and 10, a neighbor a few minutes away at 9, another at 11: joining saves too little for the drive rule. */
const splitDay = (extra = {}) => [
  row('pest', 0.015, 8, { ...HOME, ...extra.pest }),
  row('b', 0.0165, 9, extra.b),
  row('lawn', 0.015, 10, { ...HOME, ...extra.lawn }),
  row('c', 0.018, 11, extra.c),
];

async function runNight(rows) {
  const { conn, db } = makeDb({ rows });
  const { deps, mocks } = makeApplyDeps(db, { now: NOW });
  const out = await runDayReplanIfEnabled({ now: NOW, conn, deps });
  const byHour = [...db.rows].sort((a, b) => String(a.window_start).localeCompare(String(b.window_start)));
  const hours = Object.fromEntries(db.rows.map((r) => [r.id, Number(String(r.window_start).slice(0, 2))]));
  return { out, db, mocks, hours, order: byHour.map((r) => r.id), plan: db.plans[0] };
}
const apart = (hours) => Math.abs(hours.pest - hours.lawn);
const STAYED = { pest: 8, b: 9, lawn: 10, c: 11 };

beforeEach(() => {
  jest.clearAllMocks();
  for (const k of ['DAY_REPLAN_DAYS_AHEAD', 'GATE_SHARED_ARRIVAL_WINDOWS', 'GATE_TECH_START_POINTS', 'GATE_AUTO_DISPATCH_DAY_RULES', 'GATE_MULTI_TECH_CONFIRM']) delete process.env[k];
  process.env.GATE_DAY_REPLAN = 'true';
  process.env.GATE_DAY_REPLAN_JOIN_SAME_HOME = 'true';
  getCustomerSchedulingPreferences.mockResolvedValue({ preferred_time_window: null });
});
afterAll(() => { process.env = savedEnv; });

describe('the gate', () => {
  test("is on only for exactly 'true'", () => {
    for (const v of [undefined, '', 'TRUE', '1', 'shadow', ' true ']) {
      if (v === undefined) delete process.env.GATE_DAY_REPLAN_JOIN_SAME_HOME;
      else process.env.GATE_DAY_REPLAN_JOIN_SAME_HOME = v;
      expect(dayReplanJoinSameHomeLive()).toBe(false);
    }
    process.env.GATE_DAY_REPLAN_JOIN_SAME_HOME = 'true';
    expect(dayReplanJoinSameHomeLive()).toBe(true);
  });

  test('off: the split day stays as it is and no join is tried', async () => {
    delete process.env.GATE_DAY_REPLAN_JOIN_SAME_HOME;
    const night = await runNight(splitDay());
    expect(night.hours).toEqual(STAYED);
    expect(night.plan.accepted).toBe(false);
    expect(logger.info.mock.calls.flat().join('\n')).not.toMatch(/same-home join/);
    expect(JSON.parse(night.plan.close_gaps)).not.toHaveProperty('join');
  });
});

describe('the night run', () => {
  test('puts the two visits back to back and writes the day', async () => {
    const night = await runNight(splitDay());
    expect(night.plan).toMatchObject({ accepted: true, reason: 'same_home_joined', apply_status: 'applied' });
    expect(apart(night.hours)).toBe(1);
    expect(new Set(Object.values(night.hours)).size).toBe(4);
    expect(night.out.appliedVisits).toBeGreaterThan(0);
    // The reminder of every moved visit follows it, and nothing else is sent.
    expect(night.mocks.syncMovedReminders).toHaveBeenCalledTimes(night.out.appliedVisits);
  });

  test('a second night changes nothing: a joined day is not planned again', async () => {
    const first = await runNight(splitDay());
    const again = await runNight(first.db.rows);
    expect(again.hours).toEqual(first.hours);
  });

  test('shadow records the plan and writes no visit', async () => {
    process.env.GATE_DAY_REPLAN = 'shadow';
    const night = await runNight(splitDay());
    expect(night.plan).toMatchObject({ accepted: true, reason: 'same_home_joined', mode: 'shadow' });
    expect(night.hours).toEqual(STAYED);
  });

  test('visits that may not move stay: both home visits and the stop between are locked', async () => {
    const lock = { auto_dispatch_locked: true };
    const night = await runNight(splitDay({ pest: lock, b: lock, lawn: lock }));
    expect(night.hours).toEqual(STAYED);
    expect(night.plan.reason).not.toBe('same_home_joined');
    // The audit reads why from the plan row.
    expect(JSON.parse(night.plan.close_gaps).join).toEqual({ reason: 'no_feasible_order' });
  });

  test('a locked home visit keeps its hour; the rest of the day moves around it', async () => {
    const night = await runNight(splitDay({ lawn: { auto_dispatch_locked: true } }));
    expect(night.hours.lawn).toBe(10);
    expect(night.plan.reason).toBe('same_home_joined');
    expect(apart(night.hours)).toBe(1);
  });

  test("a customer's preferred hours are kept", async () => {
    // Both home visits only in their own hour: no join is possible.
    getCustomerSchedulingPreferences.mockImplementation(async (customerId, serviceType) => ({
      preferred_time_window: customerId === 'cust-home'
        ? (serviceType === 'Lawn' ? { startMin: H(10), endMin: H(11) } : { startMin: H(8), endMin: H(9) })
        : { startMin: H(9), endMin: H(12) },
    }));
    const night = await runNight(splitDay({ lawn: { service_type: 'Lawn' } }));
    expect(night.hours.pest).toBe(8);
    expect(night.hours.lawn).toBe(10);
  });

  test.each([
    ['another customer', { customer_id: 'cust-other' }],
    ['another unit of the building', { service_address_line2: 'Apt 2' }],
    ['another property', { property_id: 'prop-2' }],
  ])('%s at the same point is not the same home', async (_name, lawn) => {
    const pest = lawn.property_id ? { property_id: 'prop-1' } : (lawn.service_address_line2 ? { service_address_line2: 'Apt 1' } : {});
    const night = await runNight(splitDay({ pest, lawn }));
    expect(night.hours).toEqual(STAYED);
    expect(night.plan.reason).not.toBe('same_home_joined');
  });

  test('a visit with a partial address never ties two different homes together', () => {
    const at = (id, extra) => ({ id, customer_id: 'cust-home', service_address_line1: '1 Home Ln', ...extra });
    const partial = at('partial', {});
    const parrish = at('parrish', { property_id: 'prop-1', service_address_city: 'Parrish', service_address_zip: '34219' });
    const venice = at('venice', { property_id: 'prop-2', service_address_city: 'Venice', service_address_zip: '34285' });
    const keys = (rows) => withHomeKeys(rows.map((r) => ({ id: r.id })), rows.map((r) => [{ row: r }])).map((s) => s.homeKey);
    for (const rows of [[partial, parrish, venice], [parrish, venice, partial], [venice, partial, parrish]]) {
      const [a, b, c] = keys(rows);
      expect([a, b, c]).toEqual([undefined, undefined, undefined]);
    }
    const [a, b] = keys([parrish, { ...parrish, id: 'parrish-2' }]);
    expect(a).toBeDefined();
    expect(b).toBe(a);
  });

  test('a day the drive rule takes keeps the drive plan', async () => {
    const rows = [row('a', 0.30, 8), row('pest', 0.02, 9, HOME), row('c', 0.31, 10), row('lawn', 0.02, 11, HOME)];
    const night = await runNight(rows);
    expect(night.plan).toMatchObject({ accepted: true, reason: 'accepted' });
  });

  test('a day with an afternoon gap is joined and its afternoon visits keep their hours', async () => {
    const rows = [
      row('pest', 0.015, 8, HOME), row('b', 0.0165, 9), row('lawn', 0.015, 10, HOME),
      row('p1', 0.017, 14), row('p2', 0.018, 15), row('p3', 0.019, 16, { estimated_duration_minutes: 30 }),
    ];
    const night = await runNight(rows);
    expect(night.plan.reason).toBe('same_home_joined');
    expect(night.plan.apply_status).toBe('applied');
    expect(apart(night.hours)).toBe(1);
    expect(night.hours).toMatchObject({ p1: 14, p2: 15, p3: 16 });
  });

  test('a full day of 9 stops is joined too', async () => {
    const rows = [
      row('pest', 0.015, 8, HOME), row('b', 0.0165, 9), row('lawn', 0.015, 10, HOME),
      ...[11, 12, 13, 14, 15].map((h, i) => row(`s${i}`, 0.017 + i * 0.001, h, { estimated_duration_minutes: 30 })),
      row('x', 0.022, 16, { auto_dispatch_locked: true, estimated_duration_minutes: 15 }),
    ];
    const night = await runNight(rows);
    expect(night.plan.stop_count).toBe(9);
    expect(night.plan.reason).toBe('same_home_joined');
    expect(apart(night.hours)).toBe(1);
  });
});

describe('the limits', () => {
  const verdict = (over) => evaluateVerdict({
    current: { driveMin: 60, endMin: H(14) }, planned: { driveMin: 70, endMin: H(14) + 10 }, minSavingMin: 10,
    joinAllowanceMin: 10, currentSplits: 1, plannedSplits: 0, movedHouseholds: 3, closeMin: H(17), ...over,
  });

  test('10 more minutes of drive, 10 minutes later and 3 households are the most', () => {
    expect(verdict({})).toEqual({ accepted: true, reason: 'same_home_joined' });
    expect(verdict({ planned: { driveMin: 71, endMin: H(14) } }).reason).toBe('join_drive_over_limit');
    expect(verdict({ planned: { driveMin: 60, endMin: H(14) + 11 } }).reason).toBe('join_ends_too_late');
    expect(verdict({ planned: { driveMin: 60, endMin: H(14), returnAtMin: H(17) + 1 }, returnByMin: H(17) }).reason).toBe('join_ends_too_late');
    expect(verdict({ movedHouseholds: 4 }).reason).toBe('join_moves_too_many');
    expect(verdict({ plannedSplits: 1 }).reason).toBe('same_home_still_split');
    expect(verdict({ currentOverlaps: 0, plannedOverlaps: 1 }).reason).toBe('overlaps_increased');
  });

  test('the planner refuses a join that costs more drive than the limit', () => {
    const stop = (id, hour, homeKey) => ({
      id, lat: HQ.lat, lng: HQ.lng, slotStartMin: H(hour), slotWidthMin: 60, workMin: 30, movable: true, pref: null, customerId: homeKey || id, ...(homeKey ? { homeKey } : {}),
    });
    const stops = [stop('p', 8, 'home'), stop('b', 9), stop('l', 10, 'home')];
    // b is on the way between the start and the home on both sides; any other order pays `cost` once more.
    const legs = (cost) => (a, b) => (a.homeKey && b.homeKey ? cost : 10);
    const at = (cost) => planDay({ stops, origin: HQ, departureMin: H(8), legMin: legs(cost), options: { joinAllowanceMin: 10 } });
    expect(at(20)).toMatchObject({ accepted: true, reason: 'same_home_joined', currentSplits: 1, plannedSplits: 0 });
    expect(at(21).accepted).toBe(false);
  });

  test('more stops than the exact search takes: the quick search joins them inside the same limits', () => {
    const lngs = [0.015, 0.0165, 0.015, 0.017, 0.018, 0.019, 0.02, 0.021, 0.022, 0.023, 0.024];
    const stops = lngs.map((off, i) => ({
      id: `s${String(i).padStart(2, '0')}`, lat: HQ.lat, lng: HQ.lng + off, slotStartMin: H(8 + i), slotWidthMin: 60, workMin: 30, movable: true, pref: null,
      customerId: i === 0 || i === 2 ? 'cust-home' : `c${i}`, ...(i === 0 || i === 2 ? { homeKey: 'home' } : {}),
    }));
    const legMin = (a, b) => 5 + Math.abs(a.lng - b.lng) * 500;
    const out = planDay({ stops, origin: HQ, departureMin: H(8), legMin, options: { joinAllowanceMin: 10, closeMin: H(20) } });
    expect(out).toMatchObject({ accepted: true, reason: 'same_home_joined', plannedSplits: 0 });
    expect(out.best.driveMin).toBeLessThanOrEqual(out.current.driveMin + 10);
    expect(out.movedHouseholds).toBeLessThanOrEqual(3);
  });

  test('the rest of the day keeps its hours: an afternoon gap does not use up the household limit', () => {
    const hours = [8, 9, 10, 14, 15, 16];
    const stops = hours.map((h, i) => ({
      id: `s${h}`, lat: HQ.lat, lng: HQ.lng, slotStartMin: H(h), slotWidthMin: 60, workMin: 30, movable: true, pref: null,
      customerId: i === 0 || i === 2 ? 'cust-home' : `c${h}`, ...(i === 0 || i === 2 ? { homeKey: 'home' } : {}),
    }));
    const out = planDay({ stops, origin: HQ, departureMin: H(8), legMin: () => 1, options: { joinAllowanceMin: 10 } });
    expect(out).toMatchObject({ accepted: true, reason: 'same_home_joined', plannedSplits: 0 });
    expect(out.movedHouseholds).toBeLessThanOrEqual(2);
    expect(out.changes.filter((c) => c.fromMin >= H(14))).toEqual([]);
  });

  // Days a random comparison with an unpruned search found: the first join met drives too much on the trip home, and a
  // cheaper one that re-times one more household comes later. [hour, y, x (minutes from the start), work, movable, home]
  test.each([
    [[[12, -1, -4, 24, true, 'A'], [13, -14, -3, 50, false], [14, -1, -4, 51, false, 'A'], [15, 10, 0, 58, true], [16, 17, 9, 49, true]]],
    [[[10, -13, -28, 31, true, 'A'], [11, -5, -17, 35, true], [12, 8, -26, 55, true], [13, -13, -28, 55, true, 'A'], [14, 8, 30, 44, true], [16, -22, 26, 30, true]]],
    [[[8, 16, -2, 41, false, 'A'], [9, -6, -37, 41, true], [10, 12, -24, 23, true], [11, 4, 35, 43, false], [12, 16, -2, 28, true, 'A']]],
  ])('a join over the drive limit never hides one inside it', (day) => {
    const stops = day.map(([hour, y, x, workMin, movable, homeKey], i) => ({
      id: `s${i}`, lat: HQ.lat + y / 150, lng: HQ.lng + x / 150, slotStartMin: H(hour), slotWidthMin: 60, workMin, movable, pref: null,
      customerId: homeKey || `c${i}`, ...(homeKey ? { homeKey } : {}),
    }));
    const legMin = (a, b) => 2 + Math.hypot(a.lat - b.lat, a.lng - b.lng) * 150;
    const out = planDay({ stops, origin: HQ, departureMin: H(8), legMin, options: { joinAllowanceMin: 10 } });
    expect(out).toMatchObject({ accepted: true, reason: 'same_home_joined', movedHouseholds: 3 });
  });

  test('countSplitStays counts the extra stays per home', () => {
    const stops = ['a', 'a', null, 'b', 'a', 'b'].map((homeKey) => ({ homeKey }));
    expect(countSplitStays(stops, [0, 1, 2, 3, 5, 4])).toBe(1);
    expect(countSplitStays(stops, [0, 1, 4, 3, 5, 2])).toBe(0);
    expect(countSplitStays(stops, [0, 2, 1, 3, 4, 5])).toBe(3);
  });
});
