/**
 * Day-only promise on the nightly day re-plan (services/day-replan, owner 2026-11-05 "D2 a", 2026-11-22): a stop the
 * customer was told only the DAY for may change its hour inside that day: a first or
 * one-time visit and a person-placed visit told only the day are movable. A customer-confirmed stop, a stop told an
 * hour (a known slot, or an unknown window) and every other existing reason stay fixed. A failed level read fails
 * CLOSED. The app records whether the customer asked for the time (`askRecorded`), and then set_time
 * (time-promise.dayOnlyEligibility, mocked here; set_time_unread when the answer cannot be read) fixes a stop FIRST,
 * whatever it was told, so a day-only notice no longer frees a time the customer asked for. A hand-built context without
 * `askRecorded`: `setTime` is never read or used. Same harness as night-told-lock-day-replan
 * and day-replan-apply; the promise reader (told-visits) is mocked. Synthetic ids only.
 */
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/route-reorder', () => ({ _internals: { LIVE_HOLD_SQL: '(live-hold)' }, CUSTOMER_PREMISE_ALIASES: [] }));
jest.mock('../services/auto-dispatch/preferences', () => ({ getCustomerSchedulingPreferences: jest.fn() }));
jest.mock('../services/scheduling/occupancy', () => ({ techScopedConfirmActive: jest.fn(() => false) }));
jest.mock('../services/auto-dispatch/candidate-slots', () => ({
  DAY_OPEN: 8 * 60, DAY_CLOSE: 17 * 60, violatesPreferredTime: jest.fn(), _internals: { isSaturday: jest.fn(), isWeekendDay: jest.fn() },
}));
// loadPromiseFacts (the day re-plan's one promise read) answers from the loadPromiseLevels fake, with no told start.
jest.mock('../services/auto-dispatch/told-visits', () => {
  const loadPromiseLevels = jest.fn();
  const loadPromiseFacts = jest.fn(async (...args) => new Map([...(await loadPromiseLevels(...args))].map(([id, level]) => [id, { level, start: null }])));
  return {
    loadToldVisitIds: jest.fn(),
    loadPromiseLevels,
    loadPromiseFacts,
    loadSignupEmailToldVisitIds: jest.fn(async () => new Set()),
    readSnapshot: (conn, fn) => fn(conn),
  };
});
const factsFrom = (levelsFn) => async (...args) => new Map([...(await levelsFn(...args))].map(([id, level]) => [id, { level, start: null }]));
jest.mock('../services/time-promise', () => ({ ...jest.requireActual('../services/time-promise'), dayOnlyEligibility: jest.fn() }));
jest.mock('../services/auto-dispatch/eligibility', () => ({
  ...jest.requireActual('../services/auto-dispatch/eligibility'),
  isPersonPlacedVisit: jest.fn(async () => ({ placed: false })),
}));

const { loadToldVisitIds, loadPromiseLevels } = require('../services/auto-dispatch/told-visits');
const { isPersonPlacedVisit } = require('../services/auto-dispatch/eligibility');
const { dayOnlyEligibility } = require('../services/time-promise');
const logger = require('../services/logger');
const { applyAcceptedDay } = require('../services/day-replan/apply');
const { _internals } = require('../services/day-replan');
const { HQ, row, makeDb, makeApplyDeps } = require('./helpers/day-replan-db');
const { withHour, appSimCheck } = require('../services/day-replan/app-sim');

const NOW = new Date('2026-11-03T12:00:00Z'); // 07:00 ET; ET = UTC-5
const TOMORROW = '2026-11-04';
const TECH = 'tech-1';
const H = (h) => h * 60;
const env = { techBlind: true, openMin: H(8), closeMin: H(17), departureMin: H(8) };
const toMin = (v) => { const [h, m] = String(v).slice(0, 5).split(':').map(Number); return h * 60 + m; };

const savedEnv = { ...process.env };
beforeEach(() => {
  jest.clearAllMocks();
  isPersonPlacedVisit.mockImplementation(async () => ({ placed: false }));
  loadToldVisitIds.mockReset();
  loadToldVisitIds.mockResolvedValue(new Set());
  loadPromiseLevels.mockReset();
  loadPromiseLevels.mockImplementation(async (_conn, ids) => new Map(ids.map((id) => [id, 'none'])));
  dayOnlyEligibility.mockReset();
  dayOnlyEligibility.mockImplementation(async (_conn, ids) => new Map(ids.map((id) => [id, { eligible: true, level: 'none' }])));
});
afterAll(() => { process.env = savedEnv; });

const levelsOf = (map) => async (_conn, ids) => new Map(ids.map((id) => [id, map[id] || 'none']));

describe('fixedReason with the day-told context', () => {
  const base = (extra = {}) => ({
    dateStr: TOMORROW, now: NOW, visitCounts: new Map(), customerCounts: new Map(), sent24: new Set(),
    toldLock: true, told: new Set(), personPlaced: new Set(), dayTold: new Set(), ...extra,
  });
  const stop = (extra = {}) => ({
    id: 's1', status: 'confirmed', window_start: '09:00:00', visit_id: null, customer_id: 'c1',
    is_recurring: true, recurring_parent_id: 'p1', customer_confirmed: false, ...extra,
  });
  const day = new Set(['s1']);

  test('a first or one-time visit told only the day may move; without the day mark it is first_or_one_time', () => {
    const first = stop({ is_recurring: false, recurring_parent_id: null });
    expect(_internals.fixedReason(first, base({ dayTold: day }))).toBeNull();
    expect(_internals.fixedReason(first, base())).toBe('first_or_one_time');
  });

  test('a person-placed visit told only the day may move; without the day mark it is person_placed', () => {
    expect(_internals.fixedReason(stop(), base({ dayTold: day, personPlaced: new Set(['s1']) }))).toBeNull();
    expect(_internals.fixedReason(stop(), base({ personPlaced: new Set(['s1']) }))).toBe('person_placed');
  });

  // Owner 2026-11-22: a confirmation alone no longer fixes a stop, day-told or not.
  test('a customer-confirmed day-told visit is judged like an unconfirmed one', () => {
    expect(_internals.fixedReason(stop({ customer_confirmed: true }), base({ dayTold: day })))
      .toBe(_internals.fixedReason(stop({ customer_confirmed: false }), base({ dayTold: day })));
  });

  // The told-lock rule written out as the oracle. The set-time lock is checked first and only with askRecorded, so for a
  // stop that is not in setTime nothing else may change. A confirmation is no reason (owner 2026-11-22).
  const mainRule = (row, { told, personPlaced, dayTold }) => {
    const dayOnly = !!dayTold && dayTold.has(row.id);
    if (!dayOnly && (row.is_recurring !== true || row.recurring_parent_id == null)) return 'first_or_one_time';
    if (!dayOnly && (!personPlaced || personPlaced.has(row.id))) return 'person_placed';
    if (!told || told.has(row.id)) return 'time_told';
    return null;
  };

  test('table: for a stop not in setTime, every combination of confirmed, day-only notice, first-or-one-time, person-placed (yes / no / missing) and told (yes / no / missing) gives main\'s answer, with and without askRecorded', () => {
    let cases = 0;
    for (const confirmed of [true, false]) {
      for (const dayTold of [day, new Set(), undefined]) {
        for (const firstOrOneTime of [true, false]) {
          for (const personPlaced of [day, new Set(), undefined]) {
            for (const told of [day, new Set(), undefined]) {
              for (const ask of [{}, { askRecorded: true, setTime: new Map() }]) {
                const ctx = base({ dayTold, personPlaced, told, ...ask });
                const row = stop({ customer_confirmed: confirmed, ...(firstOrOneTime ? { is_recurring: false, recurring_parent_id: null } : {}) });
                expect(_internals.fixedReason(row, ctx)).toBe(mainRule(row, ctx));
                cases += 1;
              }
            }
          }
        }
      }
    }
    expect(cases).toBe(2 * 3 * 2 * 3 * 3 * 2);
  });

  test('an hour-told visit stays fixed time_told; the day mark does not outrank an hour', () => {
    expect(_internals.fixedReason(stop(), base({ told: new Set(['s1']) }))).toBe('time_told');
    expect(_internals.fixedReason(stop(), base({ told: new Set(['s1']), dayTold: day }))).toBe('time_told');
  });

  test('the other reasons still hold for a day-told visit', () => {
    expect(_internals.fixedReason(stop({ status: 'dispatched' }), base({ dayTold: day }))).toBe('status');
    expect(_internals.fixedReason(stop(), base({ dayTold: day, sent24: day }))).toBe('reminder_24h_sent');
    expect(_internals.fixedReason(stop({ auto_dispatch_locked: true }), base({ dayTold: day }))).toBe('staff_lock');
    expect(_internals.fixedReason(stop({ estimated_duration_minutes: 150 }), base({ dayTold: day }))).toBe('multi_hour_block');
    expect(_internals.fixedReason(stop({ estimated_duration_minutes: 120 }), base({ dayTold: day }))).toBeNull();
  });

  test('the PR\'s one behavior change: with askRecorded, set_time fixes a stop FIRST, also one told only the day, and before every other told-lock reason', () => {
    const ask = (extra = {}) => base({ askRecorded: true, setTime: new Map([['s1', 'set_time']]), ...extra });
    expect(_internals.fixedReason(stop(), ask())).toBe('set_time');
    expect(_internals.fixedReason(stop(), ask({ dayTold: day }))).toBe('set_time');
    expect(_internals.fixedReason(stop({ customer_confirmed: true, is_recurring: false }), ask({ personPlaced: day, told: day }))).toBe('set_time');
    expect(_internals.fixedReason(stop(), ask({ setTime: new Map([['other', 'set_time']]), dayTold: day }))).toBeNull();
    expect(_internals.fixedReason(stop(), ask({ setTime: new Map([['s1', 'set_time_unread']]), dayTold: day }))).toBe('set_time_unread');
    // The earlier reasons still win.
    expect(_internals.fixedReason(stop({ status: 'dispatched' }), ask())).toBe('status');
    expect(_internals.fixedReason(stop(), ask({ sent24: day }))).toBe('reminder_24h_sent');
  });

  test('askRecorded with no setTime fact keeps the stop fixed as set_time_unread (fail closed)', () => {
    expect(_internals.fixedReason(stop(), base({ askRecorded: true, setTime: undefined, dayTold: day }))).toBe('set_time_unread');
  });

  test('without askRecorded (a hand-built context) a setTime fact is ignored', () => {
    const own = new Map([['s1', 'set_time']]);
    expect(_internals.fixedReason(stop(), base({ setTime: own }))).toBeNull();
    expect(_internals.fixedReason(stop({ is_recurring: false }), base({ setTime: own }))).toBe('first_or_one_time');
  });

  test('a visit with level none keeps today\'s rules', () => {
    expect(_internals.fixedReason(stop(), base())).toBeNull();
    expect(_internals.fixedReason(stop({ is_recurring: false }), base())).toBe('first_or_one_time');
    expect(_internals.fixedReason(stop(), base({ personPlaced: new Set(['s1']) }))).toBe('person_placed');
  });

  test('no dayTold in the context (a hand-built one): PR 1 behavior', () => {
    const { dayTold, ...pr1 } = base({ personPlaced: new Set(['s1']) });
    expect(dayTold).toBeDefined();
    expect(_internals.fixedReason(stop(), pr1)).toBe('person_placed');
  });
});

describe('loadSetTime', () => {
  const rows = [{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'd' }];

  test('not eligible is set_time; eligible is absent; a missing verdict and a failed-read verdict are set_time_unread; one bulk read, the told level ignored', async () => {
    dayOnlyEligibility.mockResolvedValue(new Map([
      ['a', { eligible: false, level: 'none' }],
      ['b', { eligible: true, level: 'none' }],
      ['c', { eligible: false, level: 'hour', failed: true }],
    ]));
    const fixed = await _internals.loadSetTime({}, rows, NOW);
    expect(fixed).toBeInstanceOf(Map);
    expect([...fixed].sort()).toEqual([['a', 'set_time'], ['c', 'set_time_unread'], ['d', 'set_time_unread']]);
    expect(fixed.has('b')).toBe(false);
    expect(dayOnlyEligibility).toHaveBeenCalledTimes(1);
    expect(dayOnlyEligibility).toHaveBeenCalledWith({}, ['a', 'b', 'c', 'd'], NOW, { ignoreLevel: true });
  });

  test('over the REAL reader: an online booking, a cron_selfheal booking and a visit with no reminder row are all set_time (the reason does not say who set it); an office booking can move', async () => {
    const oneTime = (id) => ({
      id, visit_id: null, status: 'pending', scheduled_date: '2026-11-15', is_recurring: false, recurring_parent_id: null,
      date_exception: null, date_exception_source: null, date_exception_at: null, customer_asked_time: null,
    });
    const reminder = (id, source) => ({ scheduled_service_id: id, source, cancelled: false, created_at: '2026-11-09T12:00:00Z' });
    const tables = {
      scheduled_services: ['heal', 'online', 'office', 'bare'].map(oneTime),
      appointment_reminders: [reminder('heal', 'cron_selfheal'), reminder('online', 'booking_new'), reminder('office', 'admin_manual')],
    };
    // Knex-shaped: every filter chains; the reads this reader makes return the table's rows (no move history).
    const conn = (table) => {
      const chain = { select: async () => tables[table] || [] };
      for (const m of ['where', 'whereIn', 'whereNotIn', 'whereNotNull', 'whereRaw', 'orderBy']) chain[m] = () => chain;
      return chain;
    };
    conn.raw = (sql) => ({ sql });
    dayOnlyEligibility.mockImplementation(jest.requireActual('../services/time-promise').dayOnlyEligibility);
    const fixed = await _internals.loadSetTime(conn, tables.scheduled_services, NOW);
    expect([...fixed].sort()).toEqual([['bare', 'set_time'], ['heal', 'set_time'], ['online', 'set_time']]);
    expect(fixed.has('office')).toBe(false);
  });

  test('a thrown read returns every id as set_time_unread and warns (fail closed)', async () => {
    dayOnlyEligibility.mockRejectedValue(new Error('verdict read down'));
    const fixed = await _internals.loadSetTime({}, rows, NOW);
    expect([...fixed].sort()).toEqual([['a', 'set_time_unread'], ['b', 'set_time_unread'], ['c', 'set_time_unread'], ['d', 'set_time_unread']]);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('set-time read failed'));
  });
});

describe('loadDayContext', () => {
  const dayRows = () => [
    { ...row('a', 0.30, 8), is_recurring: false, recurring_parent_id: null },
    { ...row('b', 0.02, 9), recurring_parent_id: 'p1' },
    { ...row('c', 0.31, 10), recurring_parent_id: 'p1' },
  ];
  const load = (rows = dayRows()) => {
    const { conn } = makeDb({ rows: rows.map((r) => ({ ...r, scheduled_date: TOMORROW })) });
    return _internals.loadDayContext(conn, TOMORROW, NOW);
  };

  test('ONE bulk level read; hour -> told, day -> dayTold', async () => {
    loadPromiseLevels.mockImplementation(levelsOf({ a: 'day', b: 'hour' }));
    const ctx = await load();
    expect(loadPromiseLevels).toHaveBeenCalledTimes(1);
    expect(loadPromiseLevels.mock.calls[0][1].sort()).toEqual(['a', 'b', 'c']);
    expect(loadToldVisitIds).not.toHaveBeenCalled();
    expect([...ctx.told]).toEqual(['b']);
    expect([...ctx.dayTold]).toEqual(['a']);
    // The ask is recorded: setTime from one bulk read, and the person-placed read as before.
    expect(ctx.askRecorded).toBe(true);
    expect(ctx.setTime).toEqual(new Map());
    expect(dayOnlyEligibility).toHaveBeenCalledTimes(1);
    expect(dayOnlyEligibility.mock.calls[0][3]).toEqual({ ignoreLevel: true });
    expect(ctx.personPlaced).toBeInstanceOf(Set);
    expect(isPersonPlacedVisit).toHaveBeenCalledTimes(3);
    expect(_internals.fixedReason({ ...dayRows()[0], customer_confirmed: false }, ctx)).toBeNull();
    expect(_internals.fixedReason({ ...dayRows()[1], customer_confirmed: false }, ctx)).toBe('time_told');
  });

  test('a failed level read keeps the whole day fixed (every row counts as hour)', async () => {
    loadPromiseLevels.mockRejectedValue(new Error('level read down'));
    const ctx = await load();
    expect([...ctx.told].sort()).toEqual(['a', 'b', 'c']);
    expect(ctx.dayTold.size).toBe(0);
    // Every row stays fixed: the one-time row by its existing reason (it comes first), the recurring rows by time_told.
    expect(dayRows().map((r) => _internals.fixedReason({ ...r, customer_confirmed: false }, ctx))).toEqual(['first_or_one_time', 'time_told', 'time_told']);
    expect(logger.warn).toHaveBeenCalled();
  });

  test('a set-time answer fixes that stop first, also one told only the day; a failed read keeps the whole day fixed', async () => {
    loadPromiseLevels.mockImplementation(levelsOf({ a: 'day', b: 'day', c: 'day' }));
    dayOnlyEligibility.mockImplementation(async (_conn, ids) => new Map(ids.map((id) => [id, { eligible: id !== 'b', level: 'none' }])));
    const ctx = await load();
    expect([...ctx.setTime]).toEqual([['b', 'set_time']]);
    expect(dayRows().map((r) => _internals.fixedReason({ ...r, customer_confirmed: false }, ctx))).toEqual([null, 'set_time', null]);
    dayOnlyEligibility.mockRejectedValue(new Error('verdict read down'));
    const failed = await load();
    expect(dayRows().map((r) => _internals.fixedReason({ ...r, customer_confirmed: false }, failed))).toEqual(['set_time_unread', 'set_time_unread', 'set_time_unread']);
  });
});

describe('recheckVisit inside the move transaction (apply mode)', () => {
  const recurring = { a: { route_order: 1, is_recurring: true, recurring_parent_id: 'p-a' }, b: { route_order: 2, is_recurring: true, recurring_parent_id: 'p-b' },
    c: { route_order: 3, is_recurring: true, recurring_parent_id: 'p-c' }, d: { route_order: 4, is_recurring: true, recurring_parent_id: 'p-d' } };
  const oneTime = {
    a: { route_order: 1, is_recurring: false, recurring_parent_id: null },
    b: { route_order: 2, is_recurring: false, recurring_parent_id: null },
    c: { route_order: 3, is_recurring: false, recurring_parent_id: null },
    d: { route_order: 4, is_recurring: false, recurring_parent_id: null },
  };
  const recurringFirst = {
    ...recurring,
    b: { route_order: 2, is_recurring: true, recurring_parent_id: null },
  };

  function world({ rowExtra, over }) {
    const visits = [['a', 8], ['b', 9], ['c', 10], ['d', 11]];
    const changes = [['a', 8, 12], ['b', 9, 13]];
    const rows = visits.map(([id, hour]) => row(id, 0.01, hour, { ...(rowExtra[id] || {}) }));
    const { conn, db } = makeDb({ rows, reminders: [] });
    db.plans.push({ id: 'plan-1', apply_status: null });
    const { deps } = makeApplyDeps(db, { now: NOW, blocks: [], over });
    const planChanges = changes.map(([id, from, to]) => ({ id, fromMin: H(from), toMin: H(to) }));
    const techRows = rows.filter((r) => r.technician_id === TECH);
    const finalStart = (r) => (planChanges.find((c) => c.id === r.id) ? planChanges.find((c) => c.id === r.id).toMin : toMin(r.window_start));
    const ordered = [...techRows].sort((a, b) => finalStart(a) - finalStart(b) || a.id.localeCompare(b.id));
    const finalGroups = ordered.map((r) => [planChanges.find((c) => c.id === r.id) ? withHour(r, finalStart(r)) : r]);
    const origin = { lat: HQ.lat, lng: HQ.lng };
    const planned = appSimCheck({ groups: finalGroups, baselineOrder: ordered.map((r) => r.id), best: null, origin, departureMin: env.departureMin, marginMin: 15 }).current;
    const hash = _internals.versionHash(rows);
    const fresh = {
      verdict: { accepted: true }, hash, origin, check: { planned }, result: { changes: planChanges, best: { order: ordered.map((r) => r.id) } },
      stops: techRows.map((r) => ({ id: r.id, slotWidthMin: r.window_end ? toMin(r.window_end) - toMin(r.window_start) : 60, openEnd: !r.window_end, workMin: 30, pref: null })),
      rowGroups: techRows.map((r) => [{ ...r }]), dayContext: { allRows: rows.map((r) => ({ ...r })) }, blocks: [],
    };
    const plan = { hash, result: { changes: planChanges } };
    const run = () => applyAcceptedDay({ conn, env, dateStr: TOMORROW, techId: TECH, plan, deps, replan: async () => fresh });
    return { db, run, rowWrites: () => db.updates.filter((u) => u.table === 'scheduled_services') };
  }
  const deps = ({ levels = {}, placed = false, setTime = [] } = {}) => ({
    isPersonPlacedVisit: jest.fn(async () => ({ placed })),
    loadSetTime: jest.fn(async (_conn, rows) => new Map(rows.map((r) => r.id).filter((id) => setTime.includes(id)).map((id) => [id, 'set_time']))),
    loadPromiseFacts: jest.fn(factsFrom(levelsOf(levels))),
  });

  test('a one-time visit told only the day is written (no first_or_one_time)', async () => {
    const over = deps({ levels: { a: 'day', b: 'day' } });
    const w = world({ rowExtra: oneTime, over });
    expect(await w.run()).toEqual({ status: 'applied', reason: 'applied', moved: 2 });
    expect(over.loadPromiseFacts).toHaveBeenCalled();
  });

  // Owner 2026-11-29 unified nightly locks: person_placed (customer_asked_time, Waves Assessment,
  // staff lock, or degraded read) ALWAYS stays fixed even when a day-only notice went out.
  test('a person-placed visit stays fixed (visit_not_movable:person_placed) even if told only the day', async () => {
    const over = deps({ levels: { a: 'day', b: 'day' }, placed: true });
    const w = world({ rowExtra: recurring, over });
    expect(await w.run()).toEqual({ status: 'skipped', reason: 'visit_not_movable:person_placed', moved: 0 });
    expect(w.rowWrites()).toEqual([]);
  });

  // Owner 2026-11-29 unified nightly locks: leftover set_time (online booking / reschedule without
  // customer_asked_time or an hour promise) no longer blocks 4:40 AM apply; degraded person_placed still fails closed.
  test('un-told visits flagged only by legacy set_time are written under unified nightly locks', async () => {
    const over = deps({ levels: { a: 'day', b: 'day' }, setTime: ['b'] });
    const w = world({ rowExtra: recurring, over });
    expect(await w.run()).toEqual({ status: 'applied', reason: 'applied', moved: 2 });
  });

  test('a degraded person-placed read fails closed (visit_not_movable:person_placed), nothing written', async () => {
    const over = deps({ levels: { a: 'day', b: 'day' } });
    over.isPersonPlacedVisit = jest.fn(async () => ({ placed: true, degraded: true }));
    const w = world({ rowExtra: recurring, over });
    expect(await w.run()).toEqual({ status: 'skipped', reason: 'visit_not_movable:person_placed', moved: 0 });
    expect(w.rowWrites()).toEqual([]);
  });

  test('a person-placed read that throws fails closed (write_failed:error), nothing written', async () => {
    const over = deps({ levels: { a: 'day', b: 'day' } });
    over.isPersonPlacedVisit = jest.fn(async () => { throw new Error('history read down'); });
    const w = world({ rowExtra: recurring, over });
    expect(await w.run()).toEqual({ status: 'failed', reason: 'write_failed:error', moved: 0 });
    expect(w.rowWrites()).toEqual([]);
  });

  // Owner 2026-11-22: a confirmation no longer stops the write; the result is the unconfirmed one.
  test('a confirmed stop told only the day is written like an unconfirmed one', async () => {
    const confirmed = world({ rowExtra: { ...recurring, b: { ...recurring.b, customer_confirmed: true } }, over: deps({ levels: { a: 'day', b: 'day' } }) });
    const plain = world({ rowExtra: recurring, over: deps({ levels: { a: 'day', b: 'day' } }) });
    const result = await confirmed.run();
    expect(result.reason).not.toBe('visit_not_movable:customer_confirmed');
    expect(result).toEqual(await plain.run());
    const sansClock = (writes) => writes.map((w) => ({ ...w, patch: { ...w.patch, updated_at: 'clock' } }));
    expect(sansClock(confirmed.rowWrites())).toEqual(sansClock(plain.rowWrites()));
  });

  test('a visit told an hour meanwhile stops the write (time_told)', async () => {
    const over = deps({ levels: { a: 'day', b: 'hour' } });
    const w = world({ rowExtra: recurring, over });
    expect(await w.run()).toEqual({ status: 'skipped', reason: 'visit_not_movable:time_told', moved: 0 });
    expect(w.rowWrites()).toEqual([]);
  });

  test('a level read that throws fails closed (time_told), nothing written', async () => {
    const over = deps();
    over.loadPromiseFacts = jest.fn(async () => { throw new Error('level read down'); });
    const w = world({ rowExtra: recurring, over });
    expect(await w.run()).toEqual({ status: 'skipped', reason: 'visit_not_movable:time_told', moved: 0 });
    expect(w.rowWrites()).toEqual([]);
  });

  // Owner 2026-11-29 unified nightly locks: an un-told one-time visit is movable (matches 4:10 AM).
  test('a one-time visit with no promise at all is written under unified nightly locks', async () => {
    const over = deps({ levels: {} });
    const w = world({ rowExtra: oneTime, over });
    expect(await w.run()).toEqual({ status: 'applied', reason: 'applied', moved: 2 });
  });

  // Owner 2026-12-15: a recurring plan's first visit is always fixed, even under unified nightly locks or day-only notice.
  test('a recurring first visit refuses in apply mode (visit_not_movable:recurring_first_visit)', async () => {
    const over = deps({ levels: { a: 'day', b: 'day' } });
    const w = world({ rowExtra: recurringFirst, over });
    expect(await w.run()).toEqual({ status: 'skipped', reason: 'visit_not_movable:recurring_first_visit', moved: 0 });
    expect(w.rowWrites()).toEqual([]);
  });

  test('applyDeps carries loadPromiseFacts, toldFactsOf and loadSetTime', () => {
    const real = _internals.applyDeps();
    expect(typeof real.loadSetTime).toBe('function');
    expect(typeof real.loadPromiseFacts).toBe('function');
    expect(typeof real.toldFactsOf).toBe('function');
    expect(real).not.toHaveProperty('dayOnlyOn');
  });
});
