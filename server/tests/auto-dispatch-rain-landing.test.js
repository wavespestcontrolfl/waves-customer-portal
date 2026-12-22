/**
 * Rain on the LANDING day (owner 2026-12-21: every automatic move of lawn work respects rain and mow days).
 * - rain-term.js: one bar for a landing day at every distance the forecast reaches: wet, and wetter than the day it leaves
 * - candidate-slots.js: the wet_day HARD filter (ordinary, one-stop and two-stop moves all use this search)
 * - two-way-swap.js: neither leg of a swap lands on a wet day
 * Synthetic visits only. No database, no forecast call.
 */
jest.mock('../services/scheduling/find-time', () => ({ findAvailableSlots: jest.fn() }));
jest.mock('../services/route-optimizer', () => ({
  ...jest.requireActual('../services/route-optimizer'), HQ: { lat: 27.39, lng: -82.39 }, haversine: () => 1,
}));
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/rebooker', () => ({
  reschedule: jest.fn(), probeMoveConflicts: jest.fn(),
  occupancyProbeEnd: (start, end) => end || `${String(Number(String(start).slice(0, 2)) + 1).padStart(2, '0')}:00`,
}));
jest.mock('../services/scheduling/occupancy', () => ({
  ...jest.requireActual('../services/scheduling/occupancy'), techScopedConfirmActive: jest.fn(() => true),
}));
jest.mock('../services/scheduling/blackout-dates', () => ({
  ...jest.requireActual('../services/scheduling/blackout-dates'), isBlackoutDate: jest.fn(async () => false),
}));
jest.mock('../services/scheduling/rain-fit', () => ({
  ...jest.requireActual('../services/scheduling/rain-fit'), bookingRainPlan: jest.fn(),
}));

const rebooker = require('../services/rebooker');
const { bookingRainPlan } = require('../services/scheduling/rain-fit');
const { findAvailableSlots } = require('../services/scheduling/find-time');
const rainTerm = require('../services/auto-dispatch/rain-term');
const { normalizePreferences } = require('../services/auto-dispatch/preferences');
const { findValidCandidateSlots } = require('../services/auto-dispatch/candidate-slots');
const { _internals: { canLegLandOnTarget } } = require('../services/auto-dispatch/two-way-swap');

const LAWN = 'Monthly Lawn Care Service';
const TODAY = '2026-07-30';
const [D3, D4, D5, D6, D7] = ['2026-08-02', '2026-08-03', '2026-08-04', '2026-08-05', '2026-08-06'];
const SAVED = process.env.GATE_AUTO_DISPATCH_SHARED_MODEL;

// Forecast wetness per date, for every area.
function forecast(byDate, mode = 'true') {
  const zones = ['bradenton_north', 'lakewood_ranch', 'palmetto', 'parrish', 'sarasota', 'venice_north_port'];
  return { mode, dates: [D3, D4, D5, D6], partial: new Set(), forecast: new Map(zones.map((z) => [z, new Map(Object.entries(byDate))])) };
}
const DRY_WEEK = { [D3]: 0, [D4]: 0, [D5]: 0, [D6]: 0 };
const outdoor = () => bookingRainPlan.mockResolvedValue({ services: [{ name: LAWN, serviceKey: null }] });
const indoor = () => bookingRainPlan.mockResolvedValue({ services: [{ name: 'Rodent Trap Check', serviceKey: null }] });
const slot = (date, start = '08:00') => ({
  date, technician: { id: 't1', name: 'Tech t1' }, start_time: start, end_time: `${String(Number(start.slice(0, 2)) + 1).padStart(2, '0')}:00`,
  detour_minutes: 5, total_drive_minutes: 20, stops_that_day: 3, score: 5,
});
const SERVICE = {
  id: 's1', customer_id: 'c1', scheduled_date: D7, technician_id: 't1', window_start: '09:00', window_end: '10:00',
  estimated_duration_minutes: 60, lat: 27.4, lng: -82.5, service_type: LAWN, customer_city: 'Parrish', customer_zip: '34219',
};
function emptyDb() {
  return jest.fn(() => {
    const c = {};
    ['where', 'whereNot', 'whereNotIn', 'whereIn', 'whereBetween', 'orWhere', 'leftJoin', 'orderBy', 'forShare'].forEach((m) => { c[m] = () => c; });
    return Object.assign(c, { select: async () => [], pluck: async () => [], first: async () => undefined });
  });
}
const ctx = (extra = {}) => ({
  db: emptyDb(), nowDate: new Date(`${TODAY}T08:10:00Z`), lockWindowDays: 5, lookaheadDays: 30, topN: 60, capabilityFor: () => 'qualified', ...extra,
});

beforeAll(() => { delete process.env.GATE_AUTO_DISPATCH_SHARED_MODEL; });
afterAll(() => { if (SAVED === undefined) delete process.env.GATE_AUTO_DISPATCH_SHARED_MODEL; else process.env.GATE_AUTO_DISPATCH_SHARED_MODEL = SAVED; });
beforeEach(() => { jest.clearAllMocks(); rebooker.probeMoveConflicts.mockResolvedValue({ rows: [] }); outdoor(); });

describe('the landing bar (rain-term.js)', () => {
  test.each([[3, D3], [4, D4], [5, D5], [6, D6]])('%i days out: 50%% wet is refused, 30%% wet is not', async (_lead, date) => {
    expect(await rainTerm.isForecastWetDestination(forecast({ ...DRY_WEEK, [date]: 0.5 }), SERVICE, date, TODAY)).toBe(true);
    expect(await rainTerm.isForecastWetDestination(forecast({ ...DRY_WEEK, [date]: 0.3 }), SERVICE, date, TODAY)).toBe(false);
  });

  test('a stormy summer week, every day as wet as the next: moves go on', async () => {
    const week = forecast({ [D3]: 0.55, [D4]: 0.5, [D5]: 0.55, [D6]: 0.5 });
    for (const date of [D5, D6]) expect(await rainTerm.isForecastWetDestination(week, SERVICE, date, TODAY)).toBe(false);
    expect((await rainTerm.wetLandingDates(week, SERVICE, TODAY)).size).toBe(0);
  });

  test('the day it leaves is in the forecast: only a wetter day is refused', async () => {
    const leaving = (wet) => [forecast({ ...DRY_WEEK, [D4]: wet, [D6]: 0.6 }), { ...SERVICE, scheduled_date: D4 }, D6, TODAY];
    expect(await rainTerm.isForecastWetDestination(...leaving(0.9))).toBe(false);
    expect(await rainTerm.isForecastWetDestination(...leaving(0.5))).toBe(true); // exact 10-point margin (0.6 - 0.5 in IEEE-754)
    expect(await rainTerm.isForecastWetDestination(...leaving(0.2))).toBe(true);
  });

  test('wetLandingDates: the wet dates for outdoor work; none for indoor work, shadow mode or no forecast', async () => {
    const wet = forecast({ ...DRY_WEEK, [D5]: 0.5, [D6]: 1 });
    expect([...await rainTerm.wetLandingDates(wet, SERVICE, TODAY)]).toEqual([D5, D6]);
    expect((await rainTerm.wetLandingDates(forecast({ ...DRY_WEEK, [D5]: 1 }, 'shadow'), SERVICE, TODAY)).size).toBe(0);
    expect((await rainTerm.wetLandingDates(null, SERVICE, TODAY)).size).toBe(0);
    indoor();
    expect((await rainTerm.wetLandingDates(wet, SERVICE, TODAY)).size).toBe(0);
  });

  test('an unread service list keeps the wet date blocked', async () => {
    bookingRainPlan.mockRejectedValue(new Error('read failed'));
    expect([...await rainTerm.wetLandingDates(forecast({ ...DRY_WEEK, [D5]: 0.9 }), SERVICE, TODAY)]).toEqual([D5]);
  });
});

describe('the wet_day filter (candidate-slots.js)', () => {
  const dates = (out) => out.candidates.map((c) => c.date);

  test('an outdoor visit is never offered a wet day; a dry day and a day past the forecast stay', async () => {
    findAvailableSlots.mockResolvedValue({ slots: [slot(D5), slot(D6), slot(D7, '10:00')] });
    const out = await findValidCandidateSlots(SERVICE, normalizePreferences(null, LAWN), ctx({ rainLanding: forecast({ ...DRY_WEEK, [D5]: 0.5 }) }));
    expect(dates(out)).toEqual([D6, D7]);
    expect(out.drops.wet_day).toBe(1);
  });

  test('indoor work and a run with no forecast are not filtered', async () => {
    findAvailableSlots.mockResolvedValue({ slots: [slot(D5), slot(D6)] });
    const none = await findValidCandidateSlots(SERVICE, normalizePreferences(null, LAWN), ctx());
    expect(dates(none)).toEqual([D5, D6]);
    expect(none.drops).not.toHaveProperty('wet_day');
    indoor();
    const inside = await findValidCandidateSlots(SERVICE, normalizePreferences(null, LAWN), ctx({ rainLanding: forecast({ ...DRY_WEEK, [D5]: 1 }) }));
    expect(dates(inside)).toEqual([D5, D6]);
  });

  test('a visit in conflict has to move, so it may still take a wet day', async () => {
    findAvailableSlots.mockResolvedValue({ slots: [slot(D5), slot(D6)] });
    rebooker.probeMoveConflicts.mockResolvedValue({
      rows: [{ id: 'o1', customer_id: 'c2', technician_id: 't1', window_start: '09:00', window_end: '10:00', estimated_duration_minutes: 60 }],
    });
    const out = await findValidCandidateSlots(SERVICE, normalizePreferences(null, LAWN), ctx({ conflictMoves: true, rainLanding: forecast({ ...DRY_WEEK, [D5]: 1 }) }));
    expect(out.current.conflict).toBeTruthy();
    expect(dates(out)).toContain(D5);
  });
});

describe('a swap leg (two-way-swap.js)', () => {
  test('never lands on a wet day', () => {
    const entry = (wetDates) => ({
      service: SERVICE, prefs: { ...normalizePreferences(null, LAWN), mowing: null }, wetDates,
      ctx: { ...ctx(), recentLeftDates: null, tierWindow: { dateFrom: D4, dateTo: D7 }, tierMeta: { mode: 'flex', radius_days: 7, anchor: D7 } },
    });
    const targetSlot = { date: D5, start_time: '09:00', end_time: '10:00', startMin: 540, endMin: 600, technician_id: 't1' };
    const land = (wetDates) => canLegLandOnTarget({ entry: entry(wetDates), targetDate: D5, targetSlot, southRule: null, run: { config: {} } });
    expect(land(null)).toBe(true);
    expect(land(new Set([D5]))).toBe(false);
  });
});
