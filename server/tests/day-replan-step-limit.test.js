/**
 * The search step limit of the day re-plan (services/day-replan/planner.js maxSearchIterations).
 * 2026-12-21: Wed Dec 30 (10 stops) got no plan five nights in a row. The exact search hit the limit and threw its
 * plan away, and the night's report said "no feasible order", which hid the cause. A day the limit cuts short is
 * planned by the quick search instead, and a day with no plan at all names the limit when a try was cut short.
 * Synthetic stops on a flat plane, one unit = one minute of driving.
 */
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const { planDay } = require('../services/day-replan/planner');
const { _internals: { planWithFallbacks } } = require('../services/day-replan');

const LIMIT = 600;
const origin = { lat: 0, lng: 0 };
const legMin = (a, b) => Math.round(Math.hypot(a.lat - b.lat, a.lng - b.lng));
const X = [40, 5, 45, 10, 50, 15, 35, 20];
const zigzag = () => X.map((x, i) => ({
  id: `p${i}`, lat: x, lng: 0, slotStartMin: (8 + i) * 60, slotWidthMin: 60, workMin: 20, movable: true, pref: null,
}));
const plan = (options) => planDay({ stops: zigzag(), origin, departureMin: 8 * 60, legMin, options });

describe('planDay', () => {
  test.each([['drive only', {}], ['with the shared-hour allowance', { overlapClearAllowanceMin: 15 }]])('a cut-short exact search still plans the day (%s)', (_name, options) => {
    const full = plan({ ...options, maxSearchIterations: 5000000 });
    const cut = plan({ ...options, maxSearchIterations: LIMIT });
    expect(full.searchIterations).toBeGreaterThan(LIMIT); // the limit really cuts this day short
    expect(full.cutShort).toBe(false);
    expect(cut.cutShort).toBe(true); // the plan says it was cut short
    expect(cut.reason).not.toBe('search_budget_exceeded');
    expect(cut.accepted).toBe(true);
    expect([...cut.best.order].sort()).toEqual(zigzag().map((s) => s.id));
    expect(cut.best.driveMin).toBeLessThan(cut.current.driveMin);
    expect(cut.best.driveMin).toBeGreaterThanOrEqual(full.best.driveMin);
  });

  test('the work stays bounded: at most two allowances per search, two searches', () => {
    expect(plan({ overlapClearAllowanceMin: 15, maxSearchIterations: LIMIT }).searchIterations).toBeLessThanOrEqual(4 * (LIMIT + 1));
  });

  test('a day the limit does not reach plans exactly as before', () => {
    const small = zigzag().slice(0, 4);
    const run = (maxSearchIterations) => planDay({ stops: small, origin, departureMin: 8 * 60, legMin, options: { maxSearchIterations } });
    expect(run(50000)).toEqual(run(5000000));
  });

  test('even a tiny limit gives a legal plan when a quick start order works', () => {
    expect(plan({ maxSearchIterations: 2 }).best).not.toBeNull();
  });

  test('a day no order can hold, cut short before that is proved: the limit is the reason', () => {
    const stops = zigzag().map((s, i) => (i < 3 ? { ...s, pref: { startMin: 480, endMin: 600 } } : s)); // three stops, two hours
    const run = (maxSearchIterations) => planDay({ stops, origin, departureMin: 8 * 60, legMin, options: { maxSearchIterations } });
    expect(run(LIMIT)).toMatchObject({ accepted: false, best: null, reason: 'search_budget_exceeded' });
    expect(run(5000000)).toMatchObject({ accepted: false, best: null, reason: 'no_feasible_order' });
  });
});

describe('planWithFallbacks (index.js)', () => {
  const HOME = { lat: 27.4, lng: -82.4 };
  const row = (i, x) => ({
    id: `v${i}`, customer_id: `c${i}`, property_id: `pr${i}`, technician_id: 't1', scheduled_date: '2026-12-30', lat: 27.4 + x / 100, lng: -82.4,
    window_start: `${String(8 + i).padStart(2, '0')}:00`, window_end: `${String(9 + i).padStart(2, '0')}:00`,
    estimated_duration_minutes: 20, service_type: 'Monthly Lawn Care Service', status: 'pending', route_order: i + 1,
  });
  const rows = X.map((x, i) => row(i, x));
  // Six lawn stops that should be done 8-10 AM so the grass dries: with one stop an hour no order can hold that.
  const lawnMorning = (r, i) => (i < 6
    ? { row: r, why: null, pref: { startMin: 480, endMin: 600 }, prefSource: 'dry_time', dryClass: 'long' }
    : { row: r, why: null, pref: null, prefSource: null });
  // Three customers chose 8-10 AM themselves (never relaxed); every other stop only wishes for it.
  const customerMorning = (r, i) => ({ row: r, why: null, pref: { startMin: 480, endMin: 600 }, prefSource: i < 3 ? 'customer' : 'dry_time', dryClass: 'long' });
  const env = (maxSearchIterations) => ({ openMin: 480, closeMin: 1020, departureMin: 450, techBlind: true, plannerOptions: { maxSearchIterations } });
  const run = (max, entryFor) => planWithFallbacks(env(max), {
    rows, entries: rows.map(entryFor), blocks: [], origin: HOME, techId: 't1',
    dayContext: { dateStr: '2026-12-30', now: new Date('2026-12-21T09:40:00Z'), allRows: rows, toldStart: new Map() },
  }).planned.result;

  test('the morning wish cannot be met and the retry is cut short: the day is still planned', () => {
    const r = run(LIMIT, lawnMorning);
    expect(r.best).not.toBeNull();
    expect(r.reason).not.toBe('no_feasible_order');
  });

  test('no try has a plan and the retry was cut short: the reason names the limit, not "no feasible order"', () => {
    expect(run(LIMIT, customerMorning)).toMatchObject({ best: null, reason: 'search_budget_exceeded' });
  });
});
