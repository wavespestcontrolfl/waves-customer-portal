/**
 * 14-day per-tech open-stop capacity evaluator (route-areas.js) and
 * autonomous Route Fill controller (route-fill-controller.js) tests.
 */
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../models/db', () => jest.fn(() => { throw new Error('tests pass conn'); }));

const routeAreas = require('../services/ads/route-areas');
const ctrl = require('../services/ads/route-fill-controller');

const T_PEST = 'tech-pest';
const T_LAWN = 'tech-lawn';
// Mon Dec 21 .. Sun Jan 3 (14 days: 2 Sundays = Dec 27, Jan 3)
const FOURTEEN_DAYS = [
  '2026-12-21', '2026-12-22', '2026-12-23', '2026-12-24', '2026-12-25', '2026-12-26', '2026-12-27',
  '2026-12-28', '2026-12-29', '2026-12-30', '2026-12-31', '2027-01-01', '2027-01-02', '2027-01-03',
];
const LIMITS = { weekday_limit: 12, saturday_limit: 8, sunday_limit: 5 }; // reserved: 11 / 7 / 4

describe('evaluateLineCapacity14d', () => {
  test('treats blank work_days as unrestricted (including Sundays when sunday_limit > 0), subtracts booked Sunday stops, and excludes Sundays when off or closed', () => {
    // Blank work_days (Adam: works any day) with sunday_limit = 5 (reserved 4) counts Sat + Sun and subtracts 3 booked Sunday stops.
    const outNull = routeAreas.evaluateLineCapacity14d({
      dates: ['2026-12-26', '2026-12-27'], // Sat (reserved 7) + Sun (reserved 4) = 11 staffed
      techIds: [T_PEST],
      workDaysByTech: { [T_PEST]: null },
      limits: LIMITS,
      stops: [
        { technicianId: T_PEST, date: '2026-12-27', done: false },
        { technicianId: T_PEST, date: '2026-12-27', done: false },
        { technicianId: T_PEST, date: '2026-12-27', done: false },
      ],
      tick: '2026-12-25T10',
    }, 'pest');
    expect(outNull).toMatchObject({
      open_stops: 8, // 7 Sat + (4 - 3) Sun = 8
      staffed_capacity: 11,
      booked_stops: 3,
      staffed_tech_days: 2,
      sunday_open: 0,
      status: 'ok',
    });

    // Explicit work_days excluding 0 (e.g., Matt Mon-Thu or Adam on days off) excludes Sunday with 0 phantom sunday_open.
    const outNoSun = routeAreas.evaluateLineCapacity14d({
      dates: ['2026-12-26', '2026-12-27'],
      techIds: [T_PEST],
      workDaysByTech: { [T_PEST]: [1, 2, 3, 4, 6] },
      limits: LIMITS,
      stops: [{ technicianId: T_PEST, date: '2026-12-27', done: false }],
    }, 'pest');
    expect(outNoSun).toMatchObject({ open_stops: 7, staffed_capacity: 7, booked_stops: 0, staffed_tech_days: 1, sunday_open: 0 });

    // Shop Sunday limit = 0 excludes Sunday even when work_days is blank.
    const outClosedSun = routeAreas.evaluateLineCapacity14d({
      dates: ['2026-12-26', '2026-12-27'],
      techIds: [T_PEST],
      workDaysByTech: { [T_PEST]: null },
      limits: { ...LIMITS, sunday_limit: 0 },
      stops: [],
    }, 'pest');
    expect(outClosedSun).toMatchObject({ open_stops: 7, staffed_capacity: 7, staffed_tech_days: 1, sunday_open: 0 });

    // Overfill on a Sunday (6 stops > 4 reserved) clamps at 0 open without stealing another tech's Saturday/Sunday slots.
    const outOverfill = routeAreas.evaluateLineCapacity14d({
      dates: ['2026-12-27'],
      techIds: [T_PEST, T_LAWN],
      workDaysByTech: { [T_PEST]: null, [T_LAWN]: [0, 3, 4, 5, 6] },
      limits: LIMITS,
      stops: Array.from({ length: 6 }, () => ({ technicianId: T_PEST, date: '2026-12-27', done: false })),
    }, 'pest');
    expect(outOverfill).toMatchObject({ open_stops: 4, staffed_capacity: 8, booked_stops: 6, staffed_tech_days: 2, sunday_open: 0 });
  });

  test('computes per-tech open stops without letting one overloaded tech steal another tech slots, rolls orphaned stops into unassigned, and ignores other-line staffed tech stops', () => {
    const out = routeAreas.evaluateLineCapacity14d({
      dates: ['2026-12-21'], // Monday: reserved limit = 11
      techIds: [T_PEST, T_LAWN],
      lineOff: [`${T_LAWN}:general`], // T_LAWN is staffed but lawn-only (pest off)
      workDaysByTech: { [T_PEST]: [1, 2, 3, 4], [T_LAWN]: [1, 2, 3, 4] },
      absent: new Set(),
      limits: LIMITS,
      stops: [
        // 5 stops on T_PEST (open = 11 - 5 = 6)
        ...Array.from({ length: 5 }, () => ({ technicianId: T_PEST, date: '2026-12-21', done: false })),
        // 8 stops on T_LAWN (staffed other-line tech — must NOT subtract from T_PEST!)
        ...Array.from({ length: 8 }, () => ({ technicianId: T_LAWN, date: '2026-12-21', done: false })),
        // 1 unassigned stop + 1 orphaned stop on non-assignable tech (2 subtracted from 6 -> 4!)
        { technicianId: null, date: '2026-12-21', done: false },
        { technicianId: 'tech-departed', date: '2026-12-21', done: false },
      ],
    }, 'pest');
    expect(out).toMatchObject({ open_stops: 4, staffed_capacity: 11, booked_stops: 7, status: 'ok' });
  });

  test('reports status=unscheduled when zero staffed tech-days exist across the 14-day window', () => {
    const out = routeAreas.evaluateLineCapacity14d({
      dates: FOURTEEN_DAYS,
      techIds: [T_PEST],
      lineOff: [`${T_PEST}:general`],
      limits: LIMITS,
      stops: [],
    }, 'pest');
    expect(out).toMatchObject({ open_stops: 0, staffed_capacity: 0, staffed_tech_days: 0, status: 'unscheduled' });
  });
});

describe('decideRouteFill 2-tick daytime 4/12 hysteresis and 24h recovery', () => {
  const activeBase = { id: 'c-pest', budget_mode: 'base', daily_budget_base: 30, daily_budget_current: 30 };
  const activeStop = { id: 'c-pest', budget_mode: 'stop', daily_budget_base: 30, daily_budget_current: 0.3 };
  const cap = (open, over = {}) => ({ line: 'pest', open_stops: open, staffed_capacity: 44, booked_stops: 44 - open, status: 'ok', core_corridor_zips: [], ...over });

  test('requires 2 consecutive daytime ticks (>=45m apart, same ET date) to confirm <=4 stop, stays idempotent on replay, and resets overnight', () => {
    const t1 = new Date('2026-12-21T15:00:00Z'); // 10:00 AM ET
    const d1 = ctrl.decideRouteFill({ campaign: activeBase, line: 'pest', capacity: cap(4, { tick: '2026-12-21T10' }), prevState: null, now: t1 });
    expect(d1).toMatchObject({ action: 'hold', budget_mode: null });
    expect(d1.nextState).toMatchObject({ lowStreak: 1, firstLowDateEt: '2026-12-21', lastTick: '2026-12-21T10' });

    // Same-tick replay 5 min later stays at streak=1 (no premature stop)
    const replay = ctrl.decideRouteFill({ campaign: activeBase, line: 'pest', capacity: cap(4, { tick: '2026-12-21T10' }), prevState: d1.nextState, now: new Date('2026-12-21T15:05:00Z') });
    expect(replay).toMatchObject({ action: 'hold', budget_mode: null });
    expect(replay.nextState.lowStreak).toBe(1);

    // 2nd daytime tick 2 hours later (12:00 PM ET) confirms STOP!
    const t2 = new Date('2026-12-21T17:00:00Z');
    const d2 = ctrl.decideRouteFill({ campaign: activeBase, line: 'pest', capacity: cap(3, { tick: '2026-12-21T12' }), prevState: d1.nextState, now: t2 });
    expect(d2).toMatchObject({ action: 'stop', budget_mode: 'stop' });
    expect(d2.nextState.lowStreak).toBe(2);

    // Overnight tick (2:00 AM ET) resets streak and holds
    const night = ctrl.decideRouteFill({ campaign: activeBase, line: 'pest', capacity: cap(2, { tick: '2026-12-22T02' }), prevState: d1.nextState, now: new Date('2026-12-22T07:00:00Z') });
    expect(night).toMatchObject({ action: 'hold', budget_mode: null });
    expect(night.nextState.lowStreak).toBe(0);
  });

  test('holds in 5..11 band, never converts spent mode, holds unknown capacity, and blocks raises while stopPending', () => {
    const day = new Date('2026-12-21T15:00:00Z');
    expect(ctrl.decideRouteFill({ campaign: activeBase, line: 'pest', capacity: cap(8), now: day })).toMatchObject({ action: 'hold', budget_mode: null });
    expect(ctrl.decideRouteFill({ campaign: { ...activeBase, budget_mode: 'spent' }, line: 'pest', capacity: cap(20), now: day })).toMatchObject({ action: 'hold', budget_mode: null });
    expect(ctrl.decideRouteFill({ campaign: activeStop, line: 'pest', capacity: cap(20, { status: 'unknown' }), now: day })).toMatchObject({ action: 'hold', budget_mode: null });
    expect(ctrl.decideRouteFill({ campaign: activeBase, line: 'pest', capacity: cap(20), prevState: { stopPending: true }, now: day })).toMatchObject({ action: 'stop', budget_mode: 'stop' });
  });

  test('enforces 24h recovery hold anchored on stoppedAt (daytime only) and preserves pre-stop restoreCeilingCents across manual cuts', () => {
    const stoppedAt = '2026-12-21T17:00:00.000Z';
    const state = ctrl.buildStateAfterBudgetPush('stop', { daily_budget_base: 30, daily_budget_current: 10 }, null, { previousDailyBudget: 10 }, 0.3, new Date(stoppedAt));
    // Owner had manually cut $30 -> $10 before stop -> restoreCeilingCents = 1000 ($10), appliedStopCents = 30 ($0.30)!
    expect(state).toMatchObject({ stoppedAt, stopReason: 'capacity', restoreCeilingCents: 1000, appliedStopCents: 30, stopPending: false });

    // Repeat stop 6h later does NOT refresh stoppedAt or overwrite restoreCeilingCents!
    const repeat = ctrl.buildStateAfterBudgetPush('stop', { daily_budget_base: 30, daily_budget_current: 0.3 }, state, { previousDailyBudget: 0.3 }, 0.3, new Date('2026-12-21T23:00:00.000Z'));
    expect(repeat.stoppedAt).toBe(stoppedAt);
    expect(repeat.restoreCeilingCents).toBe(1000);

    // 23h later with 15 open stops -> still waiting 24h hold
    const before24h = ctrl.decideRouteFill({ campaign: activeStop, line: 'pest', capacity: cap(15), prevState: state, now: new Date('2026-12-22T16:00:00Z') });
    expect(before24h).toMatchObject({ action: 'hold', budget_mode: null });

    // 24h+ later during daytime (12:00 PM ET) with 12 open stops -> restores base!
    const after24h = ctrl.decideRouteFill({ campaign: activeStop, line: 'pest', capacity: cap(12), prevState: state, now: new Date('2026-12-22T17:00:00Z') });
    expect(after24h).toMatchObject({ action: 'base', budget_mode: 'base' });
  });
});

describe('findConfigDriftError', () => {
  const validGeo = (over = {}) => ({
    search: true, presenceOnly: true, targetSearchNetwork: false, targetContentNetwork: false,
    explicitlySharedBudget: false, isPortfolioBidding: false, biddingStrategyType: 'TARGET_SPEND', cpcBidCeilingDollars: 15, ...over,
  });

  test('passes exact TARGET_SPEND config ($15 Pest / $10 Lawn) and rejects network, shared budget, portfolio, MANUAL_CPC, MAXIMIZE_CONVERSIONS, and over-cap CPC', () => {
    expect(ctrl.findConfigDriftError(validGeo(), 'pest')).toBeNull();
    expect(ctrl.findConfigDriftError(validGeo({ cpcBidCeilingDollars: 10 }), 'lawn')).toBeNull();
    expect(ctrl.findConfigDriftError(validGeo({ cpcBidCeilingDollars: 11 }), 'lawn')?.error).toMatch(/<= \$10/);
    expect(ctrl.findConfigDriftError(validGeo({ targetSearchNetwork: true }), 'pest')?.error).toMatch(/Search Partners/);
    expect(ctrl.findConfigDriftError(validGeo({ targetContentNetwork: true }), 'pest')?.error).toMatch(/Display Network/);
    expect(ctrl.findConfigDriftError(validGeo({ explicitlySharedBudget: true }), 'pest')?.error).toMatch(/shared budget/);
    expect(ctrl.findConfigDriftError(validGeo({ isPortfolioBidding: true }), 'pest')?.error).toMatch(/portfolio/);
    expect(ctrl.findConfigDriftError(validGeo({ biddingStrategyType: 'MANUAL_CPC' }), 'pest')?.error).toMatch(/TARGET_SPEND/);
    expect(ctrl.findConfigDriftError(validGeo({ biddingStrategyType: 'MAXIMIZE_CONVERSIONS', cpcBidCeilingDollars: null }), 'pest')?.error).toMatch(/TARGET_SPEND/);
  });
});
