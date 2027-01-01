// The mowing-day rule (owner 2026-12-03, always on since its gate's removal 2026-11-23): Lawn Care Service visits
// stay off the customer's mowing day and the day before it (the day after mowing is fine). The scope
// predicate, the blocked weekdays, the HARD slot filter (candidate-slots.js and
// the schedule gap tool), the 'mowing_day' conflict and its precedence, no
// needs-a-person notice for it, and the audit block. No database.
jest.mock('../services/scheduling/find-time', () => ({ findAvailableSlots: jest.fn() }));
jest.mock('../services/route-optimizer', () => ({
  ...jest.requireActual('../services/route-optimizer'),
  HQ: { lat: 27.39, lng: -82.39 },
  haversine: () => 1,
}));
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/rebooker', () => ({
  reschedule: jest.fn().mockResolvedValue({ success: true }),
  probeMoveConflicts: jest.fn(),
  occupancyProbeEnd: (start, end) => end || `${String(Number(String(start).slice(0, 2)) + 1).padStart(2, '0')}:00`,
}));
jest.mock('../services/scheduling/occupancy', () => ({
  ...jest.requireActual('../services/scheduling/occupancy'),
  techScopedConfirmActive: jest.fn(() => true),
}));
jest.mock('../services/scheduling/blackout-dates', () => ({
  ...jest.requireActual('../services/scheduling/blackout-dates'),
  isBlackoutDate: jest.fn(async () => false),
}));

const db = require('../models/db');
const rebooker = require('../services/rebooker');
const blackout = require('../services/scheduling/blackout-dates');
const { findAvailableSlots } = require('../services/scheduling/find-time');
const mowingDays = require('../services/auto-dispatch/mowing-days');
const { normalizePreferences, getCustomerSchedulingPreferences } = require('../services/auto-dispatch/preferences');
const { findValidCandidateSlots } = require('../services/auto-dispatch/candidate-slots');
const { currentConflict } = require('../services/auto-dispatch/current-conflict');
const { analyzeGapCandidate } = require('../services/scheduling/gap-candidates');
const { _internals: { evaluatePlacement, standingConflict } } = require('../services/auto-dispatch');

const SAVED = { shared: process.env.GATE_AUTO_DISPATCH_SHARED_MODEL };
function restore(name, value) {
  if (value === undefined) delete process.env[name]; else process.env[name] = value;
}
beforeAll(() => {
  delete process.env.GATE_AUTO_DISPATCH_SHARED_MODEL;
});
afterAll(() => {
  restore('GATE_AUTO_DISPATCH_SHARED_MODEL', SAVED.shared);
});
beforeEach(() => {
  jest.clearAllMocks();
  blackout.isBlackoutDate.mockResolvedValue(false);
  rebooker.probeMoveConflicts.mockResolvedValue({ rows: [] });
});

const LAWN = 'Monthly Lawn Care Service';
// 2026-08-03 is Monday, 2026-08-04 is Tuesday. Mowing on Tuesday blocks Monday and Tuesday (Wednesday is fine).
const MON = '2026-08-03';
const TUE = '2026-08-04';
const WED = '2026-08-05';
const THU = '2026-08-06';

// A table-aware query stub: `tables[name]` gives what select / pluck / first resolve to.
function tableDb(tables = {}) {
  return jest.fn((name) => {
    const t = tables[name] || {};
    const c = {};
    ['where', 'whereNot', 'whereNotIn', 'whereIn', 'whereBetween', 'orWhere', 'leftJoin', 'orderBy', 'forShare']
      .forEach((m) => { c[m] = () => c; });
    c.select = async () => t.rows || [];
    c.pluck = async () => t.pluck || [];
    c.first = async () => t.first;
    return c;
  });
}

const prefsFor = (row = { mowing_days: ['Tue'] }, serviceType = LAWN) => mowingDays.withMowingRule(normalizePreferences(row, serviceType), row);

describe('scope and blocked weekdays', () => {
  test('Lawn Care Service plans are in; tree & shrub, aeration, dethatching, pest and palm are out', () => {
    for (const name of ['Every 6 Weeks Lawn Care Service', 'Monthly Lawn Care Service', 'Bi-Monthly Lawn Care Service', 'Quarterly Lawn Care Service']) {
      expect(mowingDays.isLawnCareService(name)).toBe(true);
    }
    for (const name of ['Tree & Shrub Care Service', 'Lawn Aeration', 'Lawn Plug Aeration', 'Lawn Dethatching', 'Quarterly Pest Control Service', 'Palm Injection', '', null]) {
      expect(mowingDays.isLawnCareService(name)).toBe(false);
    }
  });

  test('each mowing day and the day before it, wrapping the week (day after is fine)', () => {
    expect(mowingDays.blockedWeekdays(['Mon'])).toEqual([0, 1]);
    expect(mowingDays.blockedWeekdays(['Tue'])).toEqual([1, 2]);
    expect(mowingDays.blockedWeekdays(['Sat'])).toEqual([5, 6]);
    expect(mowingDays.blockedWeekdays(['Sun'])).toEqual([0, 6]);
    expect(mowingDays.blockedWeekdays(['Mon', 'Thu'])).toEqual([0, 1, 3, 4]);
    // Sun + Tue mowing: Sat/Sun/Mon/Tue blocked; Wed (day after Tue) is open.
    expect(mowingDays.blockedWeekdays(['Sun', 'Tue'])).toEqual([0, 1, 2, 6]);
  });

  test('the customer\'s preferred day is never blocked', () => {
    expect(mowingDays.blockedWeekdays(['Tue'], [1])).toEqual([2]);
    const prefs = prefsFor({ preferred_day: 'monday', mowing_days: ['Tue'] });
    expect(prefs.preferred_day_indexes).toEqual([1]);
    expect(prefs.mowing.blocked_weekdays).toEqual([2]);
  });

  test('a legacy JSON string reads like the array; empty or invalid blocks nothing', () => {
    expect(mowingDays.blockedWeekdays('["Wed"]')).toEqual([2, 3]);
    for (const bad of [null, undefined, '', 'not json', '{"a":1}', [], ['Xyz'], 42]) {
      expect(mowingDays.blockedWeekdays(bad)).toEqual([]);
    }
  });

  test('the prefs carry the rule as `mowing`', () => {
    expect(prefsFor().mowing).toEqual({ days: ['Tue'], blocked_weekdays: [1, 2] });
  });

  test('a unit is in scope when any member is a Lawn Care Service visit', () => {
    const prefs = prefsFor();
    expect(mowingDays.unitRule(prefs, [{ service_type: 'Quarterly Pest Control Service' }])).toBeNull();
    expect(mowingDays.unitRule(prefs, [{ service_type: 'Quarterly Pest Control Service' }, { service_type: LAWN }])).toBe(prefs.mowing);
    expect(mowingDays.unitRule(normalizePreferences(null, LAWN), [{ service_type: LAWN }])).toBeNull();
  });
});

describe('preferences read', () => {
  function prefsConn(row) {
    const first = jest.fn(async () => row);
    const conn = jest.fn(() => {
      const c = { where: () => c, forShare: () => c, first };
      return c;
    });
    return { conn, first };
  }

  test('the same row read gains mowing_days and the prefs carry the rule', async () => {
    const { conn, first } = prefsConn({ preferred_day: null, mowing_days: ['Mon'] });
    const prefs = await getCustomerSchedulingPreferences('c1', LAWN, conn);
    expect(conn).toHaveBeenCalledTimes(1);
    expect(first.mock.calls[0]).toContain('mowing_days');
    expect(prefs.mowing).toEqual({ days: ['Mon'], blocked_weekdays: [0, 1] });
  });
});

const slot = (date, start = '08:00', techId = 't1') => ({
  date, technician: { id: techId, name: `Tech ${techId}` }, start_time: start, end_time: `${String(Number(start.slice(0, 2)) + 1).padStart(2, '0')}:00`,
  detour_minutes: 5, total_drive_minutes: 20, stops_that_day: 3, score: 5,
});
const SERVICE = {
  id: 's1', customer_id: 'c1', scheduled_date: TUE, technician_id: 't1', window_start: '09:00', window_end: '10:00',
  estimated_duration_minutes: 60, lat: 27.4, lng: -82.5, service_type: LAWN,
};
const ctx = (extra = {}) => ({
  db: tableDb(),
  nowDate: new Date('2026-06-19T16:00:00Z'),
  lockWindowDays: 14,
  lookaheadDays: 90,
  topN: 60,
  capabilityFor: () => 'qualified',
  ...extra,
});

describe('HARD filter (candidate-slots.js)', () => {
  const SLOTS = [slot(TUE, '10:00'), slot(WED), slot(THU)];

  test('a slot on a blocked weekday is dropped and counted as mowing_day; the day after mowing is allowed', async () => {
    findAvailableSlots.mockResolvedValue({ slots: SLOTS });
    const out = await findValidCandidateSlots(SERVICE, prefsFor(), ctx());
    expect(out.candidates.map((c) => c.date)).toEqual([WED, THU]);
    expect(out.drops.mowing_day).toBe(1);
    expect(out.mowing).toMatchObject({ blocked_weekdays: [1, 2] });
    // Day before mowing (Monday when mowing is Tuesday) is also dropped; day after Monday mowing (Tuesday) is allowed.
    findAvailableSlots.mockResolvedValue({ slots: [slot(MON, '10:00'), slot(TUE, '10:00'), slot(WED)] });
    const afterMon = await findValidCandidateSlots(SERVICE, prefsFor({ mowing_days: ['Mon'] }), ctx());
    expect(afterMon.candidates.map((c) => c.date)).toEqual([TUE, WED]);
    expect(afterMon.drops.mowing_day).toBe(1);
  });

  test('a pest visit is not filtered; the preferred-day filter still comes first', async () => {
    findAvailableSlots.mockResolvedValue({ slots: SLOTS });
    const pest = { ...SERVICE, service_type: 'Quarterly Pest Control Service' };
    const out = await findValidCandidateSlots(pest, prefsFor({ mowing_days: ['Tue'] }, pest.service_type), ctx());
    expect(out.candidates).toHaveLength(3);
    expect(out).not.toHaveProperty('mowing');
    // Preferred Wednesday: Tuesday and Thursday fail the preferred day before the mowing rule.
    const wed = await findValidCandidateSlots(SERVICE, prefsFor({ preferred_day: 'wednesday', mowing_days: ['Tue'] }), ctx());
    expect(wed.candidates.map((c) => c.date)).toEqual([WED]);
    expect(wed.drops).toMatchObject({ preferred_day: 2, mowing_day: 0 });
  });
});

describe('schedule gap tool (gap-candidates.js)', () => {
  const service = {
    id: 'candidate', technician_id: null, scheduled_date: '2040-09-11', status: 'pending',
    service_type: LAWN, estimated_duration_minutes: 60, lat: 27.39, lng: -82.39,
  };
  // 2040-09-10 is a Monday.
  const options = {
    date: '2040-09-10', today: '2040-09-09', now: new Date('2040-09-09T12:00:00Z'), technicianId: 'tech',
    departureMinutes: 480, targetReturnMinutes: 1020, breakMinutes: 30, closed: false,
  };
  const candidate = (preferences, svc = service) => ({ service: svc, preferences, holds: [], siblingDates: [], deactivated: [] });

  test('a blocked date is refused as a customer date preference; pest work and an open date are not', () => {
    expect(analyzeGapCandidate(candidate(prefsFor()), [], options).reason).toBe('customer_date_preference');
    const pest = { ...service, service_type: 'Quarterly Pest Control Service' };
    expect(analyzeGapCandidate(candidate(prefsFor({ mowing_days: ['Mon'] }, pest.service_type), pest), [], options).reason)
      .not.toBe('customer_date_preference');
    expect(analyzeGapCandidate(candidate(prefsFor({ mowing_days: ['Thu'] })), [], options).reason).not.toBe('customer_date_preference');
  });
});

describe('mowing_day conflict (current-conflict.js)', () => {
  const CTX = (prefRow = { preferred_day: null, mowing_days: ['Tue'] }, extra = {}) => ({
    db: tableDb({ property_preferences: { first: prefRow }, ...extra }), conflictMoves: true,
  });

  test('a Lawn Care Service visit on a mowing day or the day before is in conflict; the day after is clear', async () => {
    expect(await currentConflict(SERVICE, CTX())).toEqual({ kind: 'mowing_day', date: TUE, mowing_days: ['Tue'] });
    expect(await currentConflict({ ...SERVICE, scheduled_date: MON }, CTX())).toEqual({ kind: 'mowing_day', date: MON, mowing_days: ['Tue'] });
    // Day after mowing (Wednesday after Tuesday mowing, or Tuesday after Monday mowing) is clear.
    expect(await currentConflict({ ...SERVICE, scheduled_date: WED }, CTX())).toBeNull();
    expect(await currentConflict(SERVICE, CTX({ preferred_day: null, mowing_days: ['Mon'] }))).toBeNull();
    // The preferred day wins.
    expect(await currentConflict(SERVICE, CTX({ preferred_day: 'tuesday', mowing_days: ['Tue'] }))).toBeNull();
  });

  test('a pest visit is in conflict only when its unit holds a Lawn Care Service member', async () => {
    const pest = { ...SERVICE, service_type: 'Quarterly Pest Control Service' };
    expect(await currentConflict(pest, CTX())).toBeNull();
    const grouped = CTX(undefined, { scheduled_services: { pluck: [LAWN] } });
    expect(await currentConflict(pest, grouped, new Set(['s1', 's1-lawn']))).toMatchObject({ kind: 'mowing_day' });
  });

  test('a closed day and an overlap come first', async () => {
    blackout.isBlackoutDate.mockResolvedValue(true);
    expect(await currentConflict(SERVICE, CTX())).toEqual({ kind: 'closed_day', date: TUE });
    blackout.isBlackoutDate.mockResolvedValue(false);
    rebooker.probeMoveConflicts.mockResolvedValue({
      rows: [{ id: 'o1', customer_id: 'c2', technician_id: 't1', window_start: '09:00', window_end: '10:00', estimated_duration_minutes: 60 }],
    });
    expect(await currentConflict(SERVICE, CTX())).toEqual({ kind: 'overlap', date: TUE, with: ['o1'] });
  });
});

describe('no needs-a-person notice for a mowing_day conflict (index.js standingConflict)', () => {
  test('a visit whose only conflict is the mowing day reads clear; an overlap does not', async () => {
    db.mockImplementation(tableDb({ scheduled_services: { first: { ...SERVICE, status: 'confirmed' } } }));
    const seen = { service: SERVICE, ctx: CTX_FOR_STANDING() };
    expect(await standingConflict(seen, 's1')).toEqual({ clear: true });
    rebooker.probeMoveConflicts.mockResolvedValue({
      rows: [{ id: 'o1', customer_id: 'c2', technician_id: 't1', window_start: '09:00', window_end: '10:00', estimated_duration_minutes: 60 }],
    });
    expect(await standingConflict(seen, 's1')).toMatchObject({ conflict: { kind: 'overlap', with: ['o1'] } });
  });
});

describe('no needs-a-person notice (needs-person-notice.js collectUnmoved)', () => {
  test('a mowing_day conflict is never collected, even when a failed re-read keeps what the run saw', () => {
    const notice = require('../services/auto-dispatch/needs-person-notice');
    const bucket = new Map();
    notice.collectUnmoved(bucket, { id: 'v1', scheduled_date: TUE }, 'NO_VALID_SLOT', { kind: 'mowing_day', date: TUE });
    expect(bucket.size).toBe(0);
    notice.collectUnmoved(bucket, { id: 'v2', scheduled_date: TUE }, 'NO_VALID_SLOT', { kind: 'overlap', date: TUE, with: ['o1'] });
    notice.collectUnmoved(bucket, { id: 'v3', scheduled_date: TUE }, 'NO_VALID_SLOT', { kind: 'closed_day', date: TUE });
    expect([...bucket.values()].map((i) => i.problem)).toEqual(['overlap', 'closed_day']);
  });
});

function CTX_FOR_STANDING() {
  return { db: tableDb({ property_preferences: { first: { preferred_day: null, mowing_days: ['Tue'] } } }), conflictMoves: true };
}

describe('evaluation and audit (index.js evaluatePlacement)', () => {
  const CONFIG = { minScoreImprovement: 15, removeStabilityFloor: 35, minDayMoveDriveSavingMinutes: 6 };
  const evalCtx = () => ctx({ conflictMoves: true, db: tableDb({ property_preferences: { first: { preferred_day: null, mowing_days: ['Tue'] } } }) });

  test('the visit is in conflict and moves to the open day without the score bar', async () => {
    findAvailableSlots.mockResolvedValue({ slots: [slot(TUE, '10:00'), slot(WED)] });
    const result = await evaluatePlacement(SERVICE, prefsFor(), evalCtx(), CONFIG, '2026-07-03');
    expect(result.kind).toBe('move');
    // The Tuesday slot never became a candidate (the move row carries no drop tally).
    expect(result.rankedCandidates.map((c) => c.date)).toEqual([WED]);
    expect(result.best).toMatchObject({ date: WED, start_time: '08:00' });
    expect(result.current.conflict).toEqual({ kind: 'mowing_day', date: TUE, mowing_days: ['Tue'] });
    expect(result.audit.constraints.conflict).toMatchObject({ kind: 'mowing_day' });
    expect(result.audit.constraints.mowing_days).toEqual({ mowing_days: ['Tue'], blocked_weekdays: [1, 2], current_blocked: true, chosen_blocked: false });
  });

  test('no open day -> the visit stays, and the row says why', async () => {
    findAvailableSlots.mockResolvedValue({ slots: [slot(TUE, '10:00')] });
    const result = await evaluatePlacement(SERVICE, prefsFor(), evalCtx(), CONFIG, '2026-07-03');
    expect(result.kind).toBe('no_change');
    expect(result.conflict).toMatchObject({ kind: 'mowing_day' });
    expect(result.audit.constraints).toMatchObject({ drops: { mowing_day: 1 }, conflict: { kind: 'mowing_day' }, mowing_days: { current_blocked: true } });
  });
});

describe('apply-time destination check (mowing-days.js assertDestinationClear, apply.js move guard)', () => {
  const refuse = (id, why) => Object.assign(new Error(`service ${id} ${why}`), { code: 'REFUSED' });
  const trxWith = (row) => tableDb({ property_preferences: { first: row } });

  test('a destination the rule as saved NOW blocks is refused, while the day after mowing is allowed', async () => {
    // Scored with Tuesday mowing (Wednesday open, day after); the customer now mows Thursday, which blocks Wednesday (day before).
    await expect(mowingDays.assertDestinationClear(trxWith({ preferred_day: null, mowing_days: ['Thu'] }), SERVICE, WED, refuse, [LAWN]))
      .rejects.toMatchObject({ code: 'REFUSED' });
    await expect(mowingDays.assertDestinationClear(trxWith({ preferred_day: null, mowing_days: ['Tue'] }), SERVICE, WED, refuse, [LAWN]))
      .resolves.toBeUndefined();
  });

  test('the customer\'s preferred day is never refused', async () => {
    await expect(mowingDays.assertDestinationClear(trxWith({ preferred_day: 'wednesday', mowing_days: ['Thu'] }), SERVICE, WED, refuse, [LAWN]))
      .resolves.toBeUndefined();
  });

  test('a unit with a Lawn Care Service member is held to the rule; a pest-only unit reads nothing', async () => {
    const PEST = 'Quarterly Pest Control Service';
    const pestService = { ...SERVICE, service_type: PEST };
    await expect(mowingDays.assertDestinationClear(trxWith({ preferred_day: null, mowing_days: ['Thu'] }), pestService, WED, refuse, [PEST, LAWN]))
      .rejects.toMatchObject({ code: 'REFUSED' });
    const trx = trxWith({ preferred_day: null, mowing_days: ['Thu'] });
    await mowingDays.assertDestinationClear(trx, pestService, WED, refuse, [PEST]);
    expect(trx).not.toHaveBeenCalled();
  });

  test('the move guard refuses a destination that turned blocked inside the move transaction', async () => {
    const { makeMoveGuard } = require('../services/auto-dispatch/apply');
    const guard = makeMoveGuard({ service: SERVICE, best: { date: WED, start_time: '08:00', technician_id: 't1' } });
    await expect(guard({ trx: trxWith({ preferred_day: null, mowing_days: ['Thu'] }), technicianId: 't1' }))
      .rejects.toMatchObject({ code: 'VISIT_AUTO_DISPATCH_CAPABILITY_GUARD', statusCode: 409, message: expect.stringContaining('mowing day') });
  });
});
