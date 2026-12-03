// The mowing-day rule (owner 2026-12-03, always on since its gate's removal 2026-11-23): Lawn Care Service visits
// stay off the customer's mowing day and the day before it (the day after mowing is fine). The scope
// predicate, the blocked weekdays, the HARD slot filter (candidate-slots.js and
// the schedule gap tool), the 'mowing_day' conflict and its precedence, no
// needs-a-person notice for it, and the audit block. No database.
// The south-zone day funnel's gate resolves at feature-gates require time (the far-south day block below).
process.env.GATE_SOUTH_ZONE_DAY_FUNNEL = 'true';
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
    // Chris S. shape (Sun + Tue mowing): Sat/Sun/Mon/Tue blocked; Wed (day after Tue) is open.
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

// Far-south days stay far-south (south-day-kept.js, owner 2026-11-12): the night run never moves a visit outside the
// funneled zones onto another DATE that holds a live far-south stop. Zones and stop dates come from the south-zone
// day funnel's own helpers; the funnel's gate is the rule's off switch. A same-day re-time is not a date move.
describe('far-south days stay far-south (south-day-kept.js)', () => {
  const logger = require('../services/logger');
  const { SouthDays } = require('../services/auto-dispatch/south-day-kept');
  const funnel = require('../services/scheduling/zone-day-funnel');
  const VENICE = { id: 'z-ven', zone_name: 'Venice / North Port', cities: ['Venice', 'Nokomis'] };
  const NORTH = { ...SERVICE, zone: 'parrish', customer_city: 'Parrish' };
  const SOUTH = { ...SERVICE, zone: 'venice', customer_city: 'Venice' };
  const STOP_WED = [{ scheduled_date: WED, zone: 'venice', service_city: 'Venice', customer_city: null }];
  const plain = () => normalizePreferences({ mowing_days: ['Mon'] }, LAWN);

  // service_zones rows, the funnel's stop read (the only chain that calls andWhere) and the mowing preferences row.
  function southDb({ stops = [], zonesFail = false, prefs } = {}) {
    const counters = { stopReads: 0 };
    const fn = jest.fn((name) => {
      const c = {};
      ['where', 'whereNot', 'whereNotIn', 'whereIn', 'whereBetween', 'orWhere', 'leftJoin', 'orderBy', 'forShare']
        .forEach((m) => { c[m] = () => c; });
      c.andWhere = () => { c.funnel = true; return c; };
      c.select = async () => {
        if (name === 'service_zones') { if (zonesFail) throw new Error('zones down'); return [VENICE]; }
        if (name === 'scheduled_services' && c.funnel) { counters.stopReads += 1; return stops; }
        return [];
      };
      c.pluck = async () => [];
      c.first = async () => (name === 'property_preferences' ? prefs : undefined);
      return c;
    });
    fn.counters = counters;
    return fn;
  }
  const run = (service, extra = {}, prefs = plain()) => findValidCandidateSlots(service, prefs, ctx({ db: southDb({ stops: STOP_WED }), ...extra }));

  beforeEach(() => { findAvailableSlots.mockResolvedValue({ slots: [slot(TUE, '10:00'), slot(WED), slot(THU)] }); });

  test('a north visit loses the date that holds a far-south stop (counted), keeps its own date and open dates', async () => {
    const out = await run(NORTH);
    expect(out.candidates.map((c) => c.date)).toEqual([TUE, THU]);
    expect(out.drops.south_day_kept).toBe(1);
  });

  test('a far-south visit may still move onto a south day; its drop tally has no south_day_kept key', async () => {
    const out = await run(SOUTH);
    expect(out.candidates.map((c) => c.date)).toEqual([TUE, WED, THU]);
    expect(out.drops).not.toHaveProperty('south_day_kept');
  });

  test('a date with no far-south stop is untouched, whatever its weekday (Friday here)', async () => {
    findAvailableSlots.mockResolvedValue({ slots: [slot('2026-08-07'), slot('2026-08-08')] });
    const out = await run(NORTH);
    expect(out.candidates.map((c) => c.date)).toEqual(['2026-08-07', '2026-08-08']);
    expect(out.drops.south_day_kept).toBe(0);
  });

  test('a same-day re-time is never dropped, even on a day that holds a far-south stop', async () => {
    findAvailableSlots.mockResolvedValue({ slots: [slot(TUE, '13:00')] });
    const out = await findValidCandidateSlots(NORTH, plain(), ctx({
      db: southDb({ stops: [{ scheduled_date: TUE, zone: 'venice', service_city: 'Venice', customer_city: null }] }),
    }));
    expect(out.candidates.map((c) => c.date)).toEqual([TUE]);
  });

  test('a visit with no zone stamp and no city fails open, with one log line', async () => {
    const out = await run({ ...SERVICE, zone: null, customer_city: null });
    expect(out.candidates.map((c) => c.date)).toEqual([TUE, WED, THU]);
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('south-day rule skipped for visit s1'));
  });

  test('a failed zone read fails open (logged) and the run keeps every date', async () => {
    const out = await findValidCandidateSlots(NORTH, plain(), ctx({ db: southDb({ stops: STOP_WED, zonesFail: true }) }));
    expect(out.candidates.map((c) => c.date)).toEqual([TUE, WED, THU]);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('failing open'));
  });

  test('zones are read once per run: three visits share one store and make one stop read', async () => {
    const db3 = southDb({ stops: STOP_WED });
    const southDays = new SouthDays();
    for (const id of ['a', 'b', 'c']) await findValidCandidateSlots({ ...NORTH, id }, plain(), ctx({ db: db3, southDays }));
    expect(db3.counters.stopReads).toBe(1);
    expect(db3.mock.calls.filter((c) => c[0] === 'service_zones')).toHaveLength(1);
    // A move changed the schedule: the next evaluation reads again.
    southDays.invalidate();
    await findValidCandidateSlots(NORTH, plain(), ctx({ db: db3, southDays }));
    expect(db3.counters.stopReads).toBe(2);
  });

  test('funnel gate off: nothing is read and nothing is dropped', async () => {
    const spy = jest.spyOn(funnel, 'funnelZoneRows').mockResolvedValue([]);
    try {
      const d = southDb({ stops: STOP_WED });
      const out = await findValidCandidateSlots(NORTH, plain(), ctx({ db: d }));
      expect(out.candidates.map((c) => c.date)).toEqual([TUE, WED, THU]);
      expect(out.drops).not.toHaveProperty('south_day_kept');
      expect(d.counters.stopReads).toBe(0);
    } finally {
      spy.mockRestore();
    }
  });

  // Per truck (GATE_MULTI_TECH_CONFIRM, owner 2026-11-19 "build south"): a far-south stop holds its date only for its
  // own technician's slots; an unassigned far-south stop (STOP_WED carries no technician) holds it for every one.
  // The switch is the scheduler's tech-scope reader (occupancy.js techScopedConfirmActive), mocked on for this suite.
  describe('per truck (GATE_MULTI_TECH_CONFIRM)', () => {
    const { techScopedConfirmActive } = require('../services/scheduling/occupancy');
    afterEach(() => techScopedConfirmActive.mockImplementation(() => true));
    const stopOf = (techId) => [{ ...STOP_WED[0], technician_id: techId }];
    const runWith = (stops, service = NORTH) => findValidCandidateSlots(service, plain(), ctx({ db: southDb({ stops }) }));

    test('on: another technician\'s far-south stop leaves the date open; the same technician\'s or an unassigned one holds it', async () => {
      techScopedConfirmActive.mockReturnValue(true);
      const other = await runWith(stopOf('t2'));
      expect(other.candidates.map((c) => c.date)).toEqual([TUE, WED, THU]);
      expect(other.drops.south_day_kept).toBe(0);
      for (const stops of [stopOf('t1'), STOP_WED]) {
        const held = await runWith(stops);
        expect(held.candidates.map((c) => c.date)).toEqual([TUE, THU]);
        expect(held.drops.south_day_kept).toBe(1);
      }
    });

    test('on: the slot\'s technician decides, so an unassigned visit keeps only the other truck\'s slot that day', async () => {
      techScopedConfirmActive.mockReturnValue(true);
      findAvailableSlots.mockResolvedValue({ slots: [slot(WED, '08:00', 't1'), slot(WED, '10:00', 't2')] });
      const out = await runWith(stopOf('t1'), { ...NORTH, technician_id: null });
      expect(out.candidates.map((c) => `${c.date} ${c.technician_id}`)).toEqual([`${WED} t2`]);
      expect(out.drops.south_day_kept).toBe(1);
    });

    test('on: a grouped visit keeps the fleet\'s zone days (each member commits on its own technician first)', async () => {
      techScopedConfirmActive.mockReturnValue(true);
      findAvailableSlots.mockResolvedValue({ slots: [slot(WED, '10:00', 't2')] });
      const offered = async (visitId) => {
        const out = await findValidCandidateSlots({ ...NORTH, visit_id: visitId, technician_id: 't1' }, plain(), ctx({
          db: southDb({ stops: stopOf('t1') }),
          ...(visitId ? { groupContext: { excludeIds: new Set(['s1', 's2']), siblings: [{ id: 's2', scheduled_date: TUE, technician_id: 't1' }], visitWindowStart: null } } : {}),
        }));
        return out.candidates.map((c) => `${c.date} ${c.technician_id}`);
      };
      // Alone, the visit may take t2's slot: the far-south stop is t1's.
      expect(await offered(null)).toEqual([`${WED} t2`]);
      // Grouped, any far-south stop holds the date, as with the gate off.
      expect(await offered('v1')).toEqual([]);
    });

    test('off: any far-south stop holds the date for the whole fleet, whoever drives it (one truck today)', async () => {
      techScopedConfirmActive.mockReturnValue(false);
      const out = await runWith(stopOf('t2'));
      expect(out.candidates.map((c) => c.date)).toEqual([TUE, THU]);
      expect(out.drops.south_day_kept).toBe(1);
    });
  });

  describe('the decision (index.js evaluatePlacement)', () => {
    const CONFIG = { minScoreImprovement: 15, removeStabilityFloor: 35, minDayMoveDriveSavingMinutes: 6 };
    const mowingCtx = (stops) => ctx({ conflictMoves: true, db: southDb({ stops, prefs: { preferred_day: null, mowing_days: ['Tue'] } }) });

    test('mowing-day move: the only open date holds a far-south stop -> the visit stays, reason SOUTH_DAY_KEPT', async () => {
        findAvailableSlots.mockResolvedValue({ slots: [slot(TUE, '10:00'), slot(WED)] });
      const result = await evaluatePlacement(NORTH, prefsFor(), mowingCtx(STOP_WED), CONFIG, '2026-07-03');
      expect(result.kind).toBe('no_change');
      expect(result.reason_code).toBe('SOUTH_DAY_KEPT');
      expect(result.audit.constraints.drops).toMatchObject({ mowing_day: 1, south_day_kept: 1 });
    });

    test('mowing-day move: another open date still takes the visit; a far-south visit may use the south day', async () => {
        findAvailableSlots.mockResolvedValue({ slots: [slot(TUE, '10:00'), slot(WED), slot(THU)] });
      const north = await evaluatePlacement(NORTH, prefsFor(), mowingCtx(STOP_WED), CONFIG, '2026-07-03');
      expect(north.kind).toBe('move');
      expect(north.rankedCandidates.map((c) => c.date)).toEqual([THU]);
      const south = await evaluatePlacement(SOUTH, prefsFor(), mowingCtx(STOP_WED), CONFIG, '2026-07-03');
      expect(south.rankedCandidates.map((c) => c.date)).toContain(WED);
    });

    test('score move: a date that would win on drive but holds a far-south stop is not taken, and the row says so', async () => {
      const low = { ...CONFIG, minScoreImprovement: 5, removeStabilityFloor: 5, minDayMoveDriveSavingMinutes: 1 };
      const better = { ...slot(WED), detour_minutes: 0, total_drive_minutes: 1, stops_that_day: 8, score: 1 };
      const worse = { ...slot(THU), detour_minutes: 60, total_drive_minutes: 90, stops_that_day: 1, score: 90 };
      const plainCtx = (stops) => ctx({ db: southDb({ stops }) });
      findAvailableSlots.mockResolvedValue({ slots: [better] });
      const open = await evaluatePlacement(NORTH, plain(), plainCtx([]), low, '2026-07-03');
      expect(open.kind).toBe('move');
      expect(open.best.date).toBe(WED);
      // Only date left in the pool: nothing to offer, reason SOUTH_DAY_KEPT.
      const held = await evaluatePlacement(NORTH, plain(), plainCtx(STOP_WED), low, '2026-07-03');
      expect(held.kind).toBe('no_change');
      expect(held.reason_code).toBe('SOUTH_DAY_KEPT');
      // Another date remains but does not beat tonight's placement: the score reason stands and the note names the rule.
      findAvailableSlots.mockResolvedValue({ slots: [better, worse] });
      const kept = await evaluatePlacement(NORTH, plain(), plainCtx(STOP_WED), low, '2026-07-03');
      expect(kept.kind).toBe('no_change');
      expect(kept.reason_code).not.toBe('SOUTH_DAY_KEPT');
      expect(kept.reason_description).toContain('SOUTH_DAY_KEPT');
      expect(kept.audit.constraints.south_day_kept).toBe(1);
    });
  });

  describe('apply time (south-day-kept.js assertDestinationClear, apply.js move guard)', () => {
    const { makeMoveGuard } = require('../services/auto-dispatch/apply');
    const guardFor = (service, date = WED) => makeMoveGuard({ service, best: { date, start_time: '08:00', technician_id: 't1' } });

    test('the move transaction refuses a date that now holds a far-south stop', async () => {
      await expect(guardFor(NORTH)({ trx: southDb({ stops: STOP_WED }), technicianId: 't1' }))
        .rejects.toMatchObject({ code: 'VISIT_AUTO_DISPATCH_CAPABILITY_GUARD', statusCode: 409, message: expect.stringContaining('far-south stop') });
    });

    test('a far-south visit, an open date, a same-day move and an unresolved visit pass; a failed read fails open', async () => {
      const { assertDestinationClear } = require('../services/auto-dispatch/south-day-kept');
      const refuse = (id, why) => Object.assign(new Error(`service ${id} ${why}`), { code: 'REFUSED' });
      const check = (service, date, trx) => assertDestinationClear(trx, service, service, date, refuse);
      await expect(check(SOUTH, WED, southDb({ stops: STOP_WED }))).resolves.toBeUndefined();
      await expect(check(NORTH, THU, southDb({ stops: STOP_WED }))).resolves.toBeUndefined();
      await expect(check(NORTH, TUE, southDb({ stops: [{ ...STOP_WED[0], scheduled_date: TUE }] }))).resolves.toBeUndefined();
      await expect(check({ ...NORTH, zone: null, customer_city: null }, WED, southDb({ stops: STOP_WED }))).resolves.toBeUndefined();
      await expect(check(NORTH, WED, southDb({ stops: STOP_WED, zonesFail: true }))).resolves.toBeUndefined();
      await expect(check(NORTH, WED, southDb({ stops: STOP_WED }))).rejects.toMatchObject({ code: 'REFUSED' });
    });

    test('per truck (GATE_MULTI_TECH_CONFIRM on): each technician a single visit can sit with decides, and the move guard passes them; a grouped visit keeps the fleet\'s view', async () => {
      const { assertDestinationClear } = require('../services/auto-dispatch/south-day-kept');
      const refuse = (id, why) => Object.assign(new Error(`service ${id} ${why}`), { code: 'REFUSED' });
      const stopOf = (techId) => [{ ...STOP_WED[0], technician_id: techId }];
      const check = (stops, techIds, row = NORTH, snapshot = NORTH) => assertDestinationClear(southDb({ stops }), row, snapshot, WED, refuse, techIds);
      // The verdict of the guard's own far-south check, for a move to t1 (best.technician_id) whose transaction writes
      // `written`: true = refused for a far-south stop, false = passed. The guard must reach that check; its later
      // checks (this mock cannot answer them) are not this test's, and any other error from the check fails the test.
      const guardHeld = async (stops, written, service = NORTH) => {
        const southDayKept = require('../services/auto-dispatch/south-day-kept');
        const spy = jest.spyOn(southDayKept, 'assertDestinationClear');
        try {
          await guardFor(service)({ trx: southDb({ stops }), technicianId: written }).catch(() => {});
          expect(spy).toHaveBeenCalledTimes(1);
          return await spy.mock.results[0].value.then(() => false, (e) => {
            if (!String(e.message).includes('far-south stop')) throw e;
            return true;
          });
        } finally {
          spy.mockRestore();
        }
      };
      const GROUPED = { ...NORTH, visit_id: 'v1' };
      const { techScopedConfirmActive } = require('../services/scheduling/occupancy');
      try {
        techScopedConfirmActive.mockReturnValue(true);
        await expect(check(stopOf('t2'), ['t1'])).resolves.toBeUndefined();
        await expect(check(stopOf('t2'), ['t2'])).rejects.toMatchObject({ code: 'REFUSED' });
        await expect(check(stopOf('t2'), ['t1', 't2'])).rejects.toMatchObject({ code: 'REFUSED' });
        await expect(check(STOP_WED, ['t1'])).rejects.toMatchObject({ code: 'REFUSED' });
        // A move whose transaction writes t1 (the rebooker's kept technician) is not held by t2's day.
        expect(await guardHeld(stopOf('t2'), 't1')).toBe(false);
        // A transaction that writes t2 (the visit was reassigned after the run ranked it) is held by t2's day, and any
        // stop holds an unassigned row.
        expect(await guardHeld(stopOf('t2'), 't2')).toBe(true);
        expect(await guardHeld(stopOf('t2'), null)).toBe(true);
        // The receiving technician's own day holds it, whatever this transaction writes.
        expect(await guardHeld(stopOf('t1'), 't2')).toBe(true);
        expect(await guardHeld(stopOf('t3'), 't2')).toBe(false);
        // A grouped visit (the moving row or the pass-1 snapshot) keeps the fleet's view: t2's stop holds a move to t1.
        await expect(check(stopOf('t2'), ['t1'], GROUPED, NORTH)).rejects.toMatchObject({ code: 'REFUSED' });
        await expect(check(stopOf('t2'), ['t1'], NORTH, GROUPED)).rejects.toMatchObject({ code: 'REFUSED' });
        expect(await guardHeld(stopOf('t2'), 't1', GROUPED)).toBe(true);
        // Off: t2's far-south stop holds the date for t1 as well.
        techScopedConfirmActive.mockReturnValue(false);
        await expect(check(stopOf('t2'), ['t1'])).rejects.toMatchObject({ code: 'REFUSED' });
        expect(await guardHeld(stopOf('t2'), 't1')).toBe(true);
      } finally {
        techScopedConfirmActive.mockImplementation(() => true);
      }
    });
  });
});
