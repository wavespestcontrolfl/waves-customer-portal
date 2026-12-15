/**
 * Nightly day re-plan runner (services/day-replan/index.js), shadow only: gate off reads nothing; shadow writes
 * plan rows to day_replan_plans and NEVER touches scheduled_services or appointment_reminders; stops are movable
 * or fixed by the owner's 2026-11-03 rules. Fake knex, synthetic ids only.
 */
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/day-replan/planner', () => {
  const actual = jest.requireActual('../services/day-replan/planner');
  return { planDay: jest.fn(actual.planDay), DEFAULT_OPTIONS: actual.DEFAULT_OPTIONS };
});
// The close-gaps measurement runs for real; one test makes it throw, one forces the pack verdict.
jest.mock('../services/day-replan/close-gaps', () => {
  const actual = jest.requireActual('../services/day-replan/close-gaps');
  return {
    ...actual, openTime: jest.fn(actual.openTime), planSims: jest.fn(actual.planSims), packVerdict: jest.fn(actual.packVerdict),
    replayRecentBookings: jest.fn(actual.replayRecentBookings),
  };
});
jest.mock('../services/scheduling/occupancy', () => ({ techScopedConfirmActive: jest.fn(() => false) }));
jest.mock('../services/auto-dispatch/candidate-slots', () => ({ DAY_OPEN: 8 * 60, DAY_CLOSE: 17 * 60 }));
jest.mock('../services/route-reorder', () => ({ _internals: { LIVE_HOLD_SQL: '(live-hold)' }, CUSTOMER_PREMISE_ALIASES: [{ customer_address_line1: 'customers.address_line1' }] }));
jest.mock('../services/auto-dispatch/preferences', () => ({ getCustomerSchedulingPreferences: jest.fn() }));
// The night told-lock's reads (its own suite: night-told-lock-day-replan.test.js): nobody was told anything, no person placed any visit.
jest.mock('../services/auto-dispatch/told-visits', () => ({
  loadToldVisitIds: jest.fn(async () => new Set()),
  loadPromiseFacts: jest.fn(async (_conn, ids) => new Map(ids.map((id) => [id, { level: 'none', start: null }]))),
}));
jest.mock('../services/time-promise', () => ({
  ...jest.requireActual('../services/time-promise'),
  // No stop has a set time here (day-only-promise-day-replan.test.js).
  dayOnlyEligibility: jest.fn(async (_conn, ids) => new Map(ids.map((id) => [id, { eligible: true, level: 'none' }]))),
}));
jest.mock('../services/auto-dispatch/eligibility', () => ({
  ...jest.requireActual('../services/auto-dispatch/eligibility'),
  isPersonPlacedVisit: jest.fn(async () => ({ placed: false })),
}));

const logger = require('../services/logger');
const { planDay } = require('../services/day-replan/planner');
const { techScopedConfirmActive } = require('../services/scheduling/occupancy');
const { getCustomerSchedulingPreferences } = require('../services/auto-dispatch/preferences');
const { runDayReplanIfEnabled, _internals } = require('../services/day-replan');

const NOW = new Date('2026-11-03T12:00:00Z'); // 07:00 ET; DST has ended, ET = UTC-5
const TOMORROW = '2026-11-04';
const TECH = '00000000-0000-4000-8000-000000000001';
const HQ = { lat: 27.4330885, lng: -82.4056801 };

/** A chainable fake knex: reads resolve from `tables`, only inserts into day_replan_plans are expected. */
function fakeConn({ stopsByDate = {}, reminders = [], failReminders = false, blocks = [] } = {}) {
  const calls = [];
  const inserts = [];
  const selects = [];
  const conn = (table) => {
    const state = { table, date: null };
    const chain = new Proxy(state, {
      get(target, prop) {
        if (prop === 'then') {
          return (resolve, reject) => {
            let out = [];
            if (table === 'scheduled_services') out = stopsByDate[target.date] || [];
            if (table === 'tech_schedule_blocks') out = blocks;
            if (table === 'appointment_reminders') {
              if (failReminders) return Promise.reject(new Error('reminders down')).then(resolve, reject);
              out = reminders;
            }
            return Promise.resolve(out).then(resolve, reject);
          };
        }
        if (prop === 'insert') {
          return (row) => { inserts.push({ table, row }); calls.push([table, 'insert']); return Promise.resolve([]); };
        }
        return (...args) => {
          calls.push([table, String(prop)]);
          if (prop === 'select') selects.push([table, args.flat()]);
          if (prop === 'where' && args[0] === 'scheduled_services.scheduled_date') target.date = args[1];
          return chain;
        };
      },
    });
    return chain;
  };
  conn.raw = (sql) => ({ sql });
  return { conn, calls, inserts, selects };
}

function row(id, lngOffset, hour, extra = {}) {
  return {
    id,
    technician_id: TECH,
    customer_id: `cust-${id}`,
    visit_id: null,
    status: 'confirmed',
    window_start: `${String(hour).padStart(2, '0')}:00:00`,
    window_end: `${String(hour + 1).padStart(2, '0')}:00:00`,
    time_window: null,
    estimated_duration_minutes: 60,
    service_type: 'Quarterly Pest Control Service',
    is_recurring: true,
    // A recurring child, so the night told-lock's first_or_one_time reason does not fix it.
    recurring_parent_id: `parent-${id}`,
    is_callback: false,
    auto_dispatch_locked: false,
    auto_dispatch_excluded: false,
    reservation_expires_at: null,
    route_order: null,
    // Each stop is its own property unless a test says otherwise.
    service_address_line1: `${id} Test Ln`,
    service_address_line2: null,
    service_address_city: 'Parrish',
    service_address_zip: '34219',
    customer_address_line1: `${id} Test Ln`,
    customer_city: 'Parrish',
    customer_zip: '34219',
    lat: HQ.lat,
    lng: HQ.lng + lngOffset,
    ...extra,
  };
}

// East of the office: far, near, far, near on slots 8, 9, 10, 11.
function zigzagRows(extra = {}) {
  return [row('a', 0.30, 8, extra.a), row('b', 0.02, 9, extra.b), row('c', 0.31, 10, extra.c), row('d', 0.03, 11, extra.d)];
}

const savedEnv = { ...process.env };
beforeEach(() => {
  jest.clearAllMocks();
  delete process.env.GATE_DAY_REPLAN;
  delete process.env.DAY_REPLAN_DAYS_AHEAD;
  delete process.env.GATE_TECH_START_POINTS;
  delete process.env.GATE_AUTO_DISPATCH_DAY_RULES;
  getCustomerSchedulingPreferences.mockResolvedValue({ preferred_time_window: null });
  techScopedConfirmActive.mockReturnValue(false);
});
afterAll(() => { process.env = savedEnv; });

describe('gate', () => {
  test('off (unset, false, garbage) returns at once and reads nothing', async () => {
    for (const value of [undefined, 'false', 'yes', '']) {
      if (value === undefined) delete process.env.GATE_DAY_REPLAN; else process.env.GATE_DAY_REPLAN = value;
      const { conn, calls } = fakeConn();
      await expect(runDayReplanIfEnabled({ now: NOW, conn })).resolves.toEqual({ status: 'off' });
      expect(calls).toEqual([]);
    }
  });
});

describe('shadow run', () => {
  beforeEach(() => { process.env.GATE_DAY_REPLAN = 'shadow'; });

  test('writes one plan row per planned tech-day and never updates a visit or a reminder', async () => {
    const { conn, calls, inserts } = fakeConn({ stopsByDate: { [TOMORROW]: zigzagRows() } });
    const out = await runDayReplanIfEnabled({ now: NOW, conn });

    expect(out).toMatchObject({ status: 'completed', days: 1, accepted: 1, skipped: [], failed: [] });
    expect(out.runId).toMatch(/^[0-9a-f-]{36}$/);
    expect(out.savedMin).toBeGreaterThanOrEqual(10);
    expect(out.changedVisits).toBeGreaterThan(0);

    expect(inserts).toHaveLength(1);
    const { table, row: plan } = inserts[0];
    expect(table).toBe('day_replan_plans');
    expect(plan).toMatchObject({
      run_id: out.runId, mode: 'shadow', technician_id: TECH, service_date: TOMORROW, stop_count: 4, accepted: true, reason: 'accepted',
    });
    expect(plan.planned_drive_min).toBeLessThan(plan.current_drive_min);
    expect(plan.saved_min).toBe(plan.current_drive_min - plan.planned_drive_min);
    expect(plan.planned_end_min).toBeLessThanOrEqual(plan.current_end_min);
    const changes = JSON.parse(plan.changes);
    expect(changes.length).toBe(out.changedVisits);
    for (const c of changes) {
      expect(Object.keys(c).sort()).toEqual(['from', 'id', 'to']);
      expect(c.from).toMatch(/^\d\d:\d\d$/);
      expect(c.to).toMatch(/^\d\d:\d\d$/);
    }
    expect(JSON.parse(plan.fixed)).toEqual([]);

    // Nothing but reads, plus the one plan insert.
    const writes = calls.filter(([, method]) => ['insert', 'update', 'del', 'delete', 'upsert', 'merge'].includes(method));
    expect(writes).toEqual([['day_replan_plans', 'insert']]);
  });

  describe('the current route savings are measured against', () => {
    // Two stops share 09:00 and the stored numbers are a real plan (1, 2, 3: whole, no gaps or repeats).
    const day = (extra = {}) => [
      row('x', 0.30, 9, { route_order: 2, ...extra.x }),
      row('y', 0.01, 9, { route_order: 1, ...extra.y }),
      row('z', 0.02, 10, { route_order: 3, ...extra.z }),
    ];
    const run = async (rows) => {
      jest.clearAllMocks();
      const { conn, inserts } = fakeConn({ stopsByDate: { [TOMORROW]: rows } });
      const out = await runDayReplanIfEnabled({ now: NOW, conn });
      const result = planDay.mock.results[0].value;
      // The table keeps the documented shape: `fixed` is an array of stops, and no baseline key is in the row.
      expect(Array.isArray(JSON.parse(inserts[0].row.fixed))).toBe(true);
      expect(Object.keys(inserts[0].row).filter((k) => /baseline|stale/.test(k))).toEqual([]);
      return { result, fixed: out.plans[0], out, call: planDay.mock.calls[0][0] };
    };

    test('a real stored order that is cheaper than clock order is the baseline (route_order 1 first)', async () => {
      // Clock order breaks the 09:00 tie by id (x, far, first); the stored order visits the near stop y first.
      const { result, fixed, call } = await run(day());
      expect(result.current.baseline).toBe('stored');
      expect(result.current.order).toEqual(['y', 'x', 'z']);
      expect(fixed.baseline).toBe('stored');
      expect(fixed).toMatchObject({ date: TOMORROW, technician_id: TECH, stored_order_stale: [] });
      expect(fixed.baseline_drive_min.stored).toBeLessThan(fixed.baseline_drive_min.clock);
      expect(call.options.baselines.map((b) => b.name)).toEqual(['stored', 'clock']);
    });

    test('the summary and the one info line name the baseline of each planned day', async () => {
      const { out } = await run(day());
      expect(out.plans).toEqual([expect.objectContaining({ date: TOMORROW, technician_id: TECH, baseline: 'stored' })]);
      expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('baselines={"stored":1}'));
    });

    test('a stored order that drives more than clock order is not used', async () => {
      // Clock order breaks the 09:00 tie by id (a, near, first); the stored order sends the van to the far stop b first.
      const rows = [row('a', 0.01, 9, { route_order: 2 }), row('b', 0.30, 9, { route_order: 1 }), row('z', 0.02, 10, { route_order: 3 })];
      const { result, fixed } = await run(rows);
      expect(result.current.baseline).toBe('clock');
      expect(result.current.order).toEqual(['a', 'b', 'z']);
      expect(fixed.baseline).toBe('clock');
      expect(fixed.baseline_drive_min.clock).toBeLessThan(fixed.baseline_drive_min.stored);
    });

    test('leftover numbering (duplicate numbers) is not a candidate: the clock order is the baseline', async () => {
      const { result, fixed, call } = await run(day({ x: { route_order: 1 }, y: { route_order: 1 } }));
      expect(fixed.stored_order_stale).toEqual(expect.arrayContaining(['duplicate']));
      expect(fixed.baseline).toBe('clock');
      expect(result.current.order).toEqual(['x', 'y', 'z']);
      expect(call.options.baselines.map((b) => b.name)).toEqual(['clock']);
      expect(Object.keys(fixed.baseline_drive_min)).toEqual(['clock']);
    });

    test('missing numbers and gaps are leftover too', async () => {
      expect((await run(day({ y: { route_order: null } }))).fixed.stored_order_stale).toEqual(expect.arrayContaining(['null']));
      expect((await run(day({ z: { route_order: 9 } }))).fixed.stored_order_stale).toEqual(expect.arrayContaining(['gap']));
    });

    test('a tie keeps the stored order, and the choice repeats', async () => {
      // Both stops at one place: either order drives the same.
      const rows = [row('x', 0.05, 9, { route_order: 2 }), row('y', 0.05, 9, { route_order: 1 }), row('z', 0.06, 10, { route_order: 3 })];
      const first = await run(rows);
      const second = await run(rows);
      expect(first.result.current.baseline).toBe('stored');
      expect(first.result.current.order).toEqual(['y', 'x', 'z']);
      expect(second.result.current.order).toEqual(first.result.current.order);
      expect(second.result.current.baseline).toBe(first.result.current.baseline);
    });
  });

  describe('co-visit rows and the app simulation', () => {
    // One customer, one property, one promised hour, no real estimate: one physical stop of one hour.
    const pairRows = () => [
      row('x1', 0.05, 9, { customer_id: 'cust-pair', estimated_duration_minutes: null, service_address_line1: '9 Pair Ln', customer_address_line1: '9 Pair Ln' }),
      row('x2', 0.05, 9, { customer_id: 'cust-pair', estimated_duration_minutes: null, service_address_line1: '9 Pair Ln', customer_address_line1: '9 Pair Ln' }),
      row('o1', 0.30, 10),
      row('o2', 0.02, 11),
    ];

    test('a movable co-visit pair is ONE movable planner stop charged one stay, and shifts both rows together', async () => {
      const rows = [
        row('o1', 0.02, 8),
        row('x1', 0.021, 13, { customer_id: 'cust-pair', estimated_duration_minutes: null, service_address_line1: '9 Pair Ln', customer_address_line1: '9 Pair Ln' }),
        row('x2', 0.021, 13, { customer_id: 'cust-pair', estimated_duration_minutes: null, service_address_line1: '9 Pair Ln', customer_address_line1: '9 Pair Ln' }),
      ];
      const { conn, inserts } = fakeConn({ stopsByDate: { [TOMORROW]: rows } });
      await runDayReplanIfEnabled({ now: NOW, conn });
      const { stops, options } = planDay.mock.calls[0][0];
      expect(stops.map((st) => st.id).sort()).toEqual(['o1', 'x1']);
      const merged = stops.find((st) => st.id === 'x1');
      expect(merged).toMatchObject({ movable: true, workMin: 60, slotStartMin: 13 * 60 });
      // Baselines name the group by its first row.
      for (const b of options.baselines) expect(b.order.sort()).toEqual(['o1', 'x1']);
      expect(JSON.parse(inserts[0].row.fixed)).toEqual([]);
      // Both rows of the co-visit pair move together to the same earlier hour.
      const changes = JSON.parse(inserts[0].row.changes);
      expect(changes.map((c) => c.id).sort()).toEqual(['x1', 'x2']);
      expect(changes[0].to).toBe(changes[1].to);
      expect(changes[0].to < '13:00').toBe(true);
    });

    test('a co-visit pair stays fixed as ONE stop when either member is individually locked', async () => {
      const rows = pairRows();
      rows[1].auto_dispatch_locked = true;
      const { conn, inserts } = fakeConn({ stopsByDate: { [TOMORROW]: rows } });
      await runDayReplanIfEnabled({ now: NOW, conn });
      const { stops } = planDay.mock.calls[0][0];
      const merged = stops.find((st) => st.id === 'x1');
      expect(merged).toMatchObject({ movable: false, workMin: 60, slotStartMin: 9 * 60 });
      expect(JSON.parse(inserts[0].row.fixed)).toEqual([
        { id: 'x1', why: 'staff_lock' },
        { id: 'x2', why: 'staff_lock' },
      ]);
    });

    test('a co-visit pair intersects member preferences and freezes when they conflict', () => {
      const lead = row('x1', 0.05, 9, { customer_id: 'cust-pair' });
      const sib = row('x2', 0.05, 9, { customer_id: 'cust-pair' });
      const overlap = _internals.plannerStop([
        { row: lead, why: null, pref: { startMin: 540, endMin: 720 } },
        { row: sib, why: null, pref: { startMin: 600, endMin: 780 } },
      ]);
      expect(overlap).toMatchObject({ movable: true, pref: { startMin: 600, endMin: 720 } });
      const conflict = _internals.plannerStop([
        { row: lead, why: null, pref: { startMin: 480, endMin: 600 } },
        { row: sib, why: null, pref: { startMin: 660, endMin: 780 } },
      ]);
      expect(conflict).toMatchObject({ movable: false, pref: null });
    });

    test('the row stores the app simulation numbers, and the summary has both sets', async () => {
      const { conn, inserts } = fakeConn({ stopsByDate: { [TOMORROW]: zigzagRows() } });
      const out = await runDayReplanIfEnabled({ now: NOW, conn });
      const plan = inserts[0].row;
      const sim = out.plans[0].app_sim;
      expect(plan.current_drive_min).toBe(sim.current.driveMin);
      expect(plan.planned_drive_min).toBe(sim.planned.driveMin);
      expect(plan.current_end_min).toBe(sim.current.endMin);
      expect(plan.planned_end_min).toBe(sim.planned.endMin);
      expect(plan.saved_min).toBe(sim.current.driveMin - sim.planned.driveMin);
      expect(sim.planned.kept).toBe(true);
      expect(out.plans[0].planner).toMatchObject({ accepted: true, reason: 'accepted' });
    });

    test('a planner plan the app simulation rejects is not accepted and lists no changes', async () => {
      // The planner (stubbed) claims a big saving by booking every stop at 08:00; the app simulation sees the van
      // reach the later stops far past their promise.
      const claim = () => ({
        current: { driveMin: 200, endMin: 900, order: ['a', 'b', 'c', 'd'], baseline: 'clock', baselineDrives: { clock: 200 } },
        best: { driveMin: 20, endMin: 800, order: ['a', 'b', 'c', 'd'], slots: { a: 480, b: 480, c: 480, d: 480 } },
        accepted: true,
        reason: 'accepted',
        savedMin: 180,
        grandfathered: [],
        changes: [{ id: 'b', fromMin: 540, toMin: 480 }],
      });
      // The pack plan (the second planDay call) claims the same plan, and the pack step refuses it for the same reason.
      planDay.mockImplementationOnce(claim).mockImplementationOnce(claim);
      const { conn, inserts } = fakeConn({ stopsByDate: { [TOMORROW]: zigzagRows() } });
      const out = await runDayReplanIfEnabled({ now: NOW, conn });
      expect(inserts[0].row).toMatchObject({ accepted: false, reason: 'app_sim_rejects', changes: '[]' });
      expect(out.accepted).toBe(0);
      expect(out.changedVisits).toBe(0);
      expect(out.plans[0].app_sim.planned.kept).toBe(false);
      expect(JSON.parse(inserts[0].row.close_gaps).p1).toMatchObject({ plan: 'pack', wouldAccept: false, reason: 'promise_missed' });
    });
  });

  describe('technician schedule blocks', () => {
    const blockRow = (start, end, extra = {}) => ({ id: 'blk', technician_id: TECH, start_time: start, end_time: end, block_type: 'blocked', ...extra });

    test('loads own and global non-available blocks for the date, always, and hands them to the planner', async () => {
      const { conn, calls } = fakeConn({
        stopsByDate: { [TOMORROW]: zigzagRows() },
        blocks: [blockRow('08:00:00', '10:00:00'), blockRow('12:00:00', '13:00:00', { technician_id: null, block_type: 'lunch' })],
      });
      await runDayReplanIfEnabled({ now: NOW, conn });
      const methods = calls.filter(([t]) => t === 'tech_schedule_blocks').map(([, m]) => m);
      expect(methods).toEqual(expect.arrayContaining(['where', 'whereNot', 'select']));
      const options = planDay.mock.calls[0][0].options;
      expect(options.blocks).toEqual([{ startMin: 480, endMin: 600 }, { startMin: 720, endMin: 780 }]);
    });

    test('a block that covers the whole day skips the day and writes no row', async () => {
      const { conn, inserts } = fakeConn({ stopsByDate: { [TOMORROW]: zigzagRows() }, blocks: [blockRow('07:00:00', '18:00:00')] });
      const out = await runDayReplanIfEnabled({ now: NOW, conn });
      expect(inserts).toEqual([]);
      expect(out.skipped).toEqual([{ date: TOMORROW, technician_id: TECH, reason: 'DAY_BLOCKED', stops: 4 }]);
    });

    test('an unreadable block table fails that tech-day closed', async () => {
      const { conn } = fakeConn({ stopsByDate: { [TOMORROW]: zigzagRows() } });
      const failing = (table) => (table === 'tech_schedule_blocks' ? { where: () => { throw new Error('blocks down'); } } : conn(table));
      failing.raw = conn.raw;
      const out = await runDayReplanIfEnabled({ now: NOW, conn: failing });
      expect(out.failed).toEqual([{ date: TOMORROW, technician_id: TECH, reason: 'PLAN_FAILED' }]);
    });

    test('a fixed stop that overlapped a block as booked is listed with a note', async () => {
      const rows = [...zigzagRows(), row('e', 0.04, 12, { auto_dispatch_locked: true, customer_id: 'cust-e' })];
      const { conn, inserts } = fakeConn({ stopsByDate: { [TOMORROW]: rows }, blocks: [blockRow('12:00:00', '13:00:00')] });
      await runDayReplanIfEnabled({ now: NOW, conn });
      expect(JSON.parse(inserts[0].row.fixed)).toEqual([{ id: 'e', why: 'staff_lock', note: 'overlaps_block_as_booked' }]);
    });
  });

  describe('day bounds', () => {
    test('the planner gets the night pass open and close, not its own copy', async () => {
      const { conn } = fakeConn({ stopsByDate: { [TOMORROW]: zigzagRows() } });
      await runDayReplanIfEnabled({ now: NOW, conn });
      const { options } = planDay.mock.calls[0][0];
      expect(options.firstHour).toBe(8);
      expect(options.closeMin).toBe(17 * 60);
    });
  });

  describe('open-ended visits', () => {
    const stopOf = (extra) => _internals.plannerStop([{ row: { ...zigzagRows()[0], ...extra }, why: null, pref: null }]);

    test('a booked end is the width; a visit with no end holds its estimated duration (else 60) and is marked open-ended', () => {
      expect(stopOf({})).toMatchObject({ slotWidthMin: 60, openEnd: false });
      expect(stopOf({ window_end: null, estimated_duration_minutes: 90 })).toMatchObject({ slotWidthMin: 90, openEnd: true });
      expect(stopOf({ window_end: null, estimated_duration_minutes: null })).toMatchObject({ slotWidthMin: 60, openEnd: true });
    });
  });

  describe('dry window', () => {
    const info = (extra = {}) => ({ mode: 'true', hours: 4, class: 'long', source: 'service_rule', window_key: 'dry_long', customer_time: false, ...extra });

    test('applies only in mode true, with no customer time, a rain-sensitive class and an in-season window', () => {
      expect(_internals.dryWindowPref(info())).toEqual({ startMin: 480, endMin: 600 });
      expect(_internals.dryWindowPref(info({ class: 'short', window_key: 'dry_short' }))).toEqual({ startMin: 480, endMin: 720 });
      expect(_internals.dryWindowPref(info({ mode: 'shadow' }))).toBeNull();
      expect(_internals.dryWindowPref(info({ mode: 'off' }))).toBeNull();
      expect(_internals.dryWindowPref(undefined)).toBeNull();
      expect(_internals.dryWindowPref(info({ customer_time: true }))).toBeNull();
      expect(_internals.dryWindowPref(info({ class: 'proof', window_key: 'dry_proof' }))).toBeNull();
      expect(_internals.dryWindowPref(info({ window_key: null }))).toBeNull();
    });

    test('mode true limits a movable stop to its dry window; shadow leaves it free; a customer time wins', async () => {
      const run = async (prefs) => {
        jest.clearAllMocks();
        getCustomerSchedulingPreferences.mockResolvedValue(prefs);
        const { conn } = fakeConn({ stopsByDate: { [TOMORROW]: zigzagRows() } });
        await runDayReplanIfEnabled({ now: NOW, conn });
        return planDay.mock.calls[0][0].stops.map((s) => s.pref);
      };
      expect(await run({ preferred_time_window: null, dry_time: info() })).toEqual(Array(4).fill({ startMin: 480, endMin: 600 }));
      expect(await run({ preferred_time_window: null, dry_time: info({ mode: 'shadow' }) })).toEqual(Array(4).fill(null));
      expect(await run({ preferred_time_window: { startMin: 780, endMin: 900 }, dry_time: info() })).toEqual(Array(4).fill({ startMin: 780, endMin: 900 }));
    });
  });

  test('looks from tomorrow out DAY_REPLAN_DAYS_AHEAD days (default 14)', async () => {
    const dates = _internals.horizonDates(NOW);
    expect(dates).toHaveLength(14);
    expect(dates[0]).toBe('2026-11-04');
    expect(dates.at(-1)).toBe('2026-11-17');
    process.env.DAY_REPLAN_DAYS_AHEAD = '3';
    expect(_internals.horizonDates(NOW)).toEqual(['2026-11-04', '2026-11-05', '2026-11-06']);
    process.env.DAY_REPLAN_DAYS_AHEAD = 'junk';
    expect(_internals.horizonDates(NOW)).toHaveLength(14);
  });

  test('fixed stops keep their hour and are listed with why', async () => {
    const rows = zigzagRows({
      a: { auto_dispatch_locked: true },
      b: { visit_id: 'v1' },
      c: { visit_id: 'v1' },
      d: { status: 'pending' },
    });
    rows.push(row('e', 0.04, 12));
    rows.push(row('f', 0.05, 13, { customer_id: 'cust-d' }));
    const reminders = [{ scheduled_service_id: 'e', reminder_24h_sent: true }];
    const { conn, inserts } = fakeConn({ stopsByDate: { [TOMORROW]: rows }, reminders });
    await runDayReplanIfEnabled({ now: NOW, conn });
    const fixed = Object.fromEntries(JSON.parse(inserts[0].row.fixed).map((f) => [f.id, f.why]));
    const moved = JSON.parse(inserts[0].row.changes).map((c) => c.id);
    for (const id of Object.keys(fixed)) expect(moved).not.toContain(id);
    expect(fixed).toEqual({
      a: 'staff_lock', b: 'grouped', c: 'grouped', e: 'reminder_24h_sent',
    });
  });

  test('reads the customer preference only for movable stops and keeps a stop fixed when it cannot be read', async () => {
    getCustomerSchedulingPreferences.mockImplementation(async (customerId) => {
      if (customerId === 'cust-c') throw new Error('prefs down');
      return { preferred_time_window: customerId === 'cust-b' ? { startMin: 660, endMin: 720 } : null };
    });
    const rows = zigzagRows({ a: { auto_dispatch_locked: true } });
    const { conn, inserts } = fakeConn({ stopsByDate: { [TOMORROW]: rows } });
    await runDayReplanIfEnabled({ now: NOW, conn });
    const asked = getCustomerSchedulingPreferences.mock.calls.map((c) => c[0]).sort();
    expect(asked).toEqual(['cust-b', 'cust-c', 'cust-d']);
    expect(JSON.parse(inserts[0].row.fixed)).toEqual(expect.arrayContaining([{ id: 'a', why: 'staff_lock' }, { id: 'c', why: 'pref_unknown' }]));
    const changeToB = JSON.parse(inserts[0].row.changes).find((c) => c.id === 'b');
    if (changeToB) expect(changeToB.to).toBe('11:00');
  });

  test.each([
    ['fewer than 2 stops', [row('a', 0.1, 8)], 'FEWER_THAN_2_STOPS'],
    ['an untimed stop', zigzagRows({ b: { window_start: null } }), 'UNTIMED_STOP'],
    ['a stop without coordinates', zigzagRows({ b: { lat: null, lng: null } }), 'STOP_WITHOUT_COORDINATES'],
    ['a stop on site', zigzagRows({ b: { status: 'on_site' } }), 'STOP_IN_PROGRESS'],
    ['a stop en route', zigzagRows({ b: { status: 'en_route' } }), 'STOP_IN_PROGRESS'],
  ])('skips a day with %s and writes no row', async (_label, rows, reason) => {
    const { conn, inserts } = fakeConn({ stopsByDate: { [TOMORROW]: rows } });
    const out = await runDayReplanIfEnabled({ now: NOW, conn });
    expect(inserts).toEqual([]);
    expect(out.days).toBe(0);
    expect(out.skipped).toEqual([{ date: TOMORROW, technician_id: TECH, reason, stops: rows.length }]);
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining(reason));
  });

  test('an unreadable reminder table skips the day (fail closed) and the run reports it', async () => {
    const { conn, inserts } = fakeConn({ stopsByDate: { [TOMORROW]: zigzagRows() }, failReminders: true });
    const out = await runDayReplanIfEnabled({ now: NOW, conn });
    expect(inserts).toEqual([]);
    expect(out.status).toBe('completed_with_errors');
    expect(out.failed).toEqual([{ date: TOMORROW, reason: 'LOAD_FAILED' }]);
  });

  test('a failed plan insert is reported, never thrown', async () => {
    const { conn } = fakeConn({ stopsByDate: { [TOMORROW]: zigzagRows() } });
    // Only the INSERT fails: the recovery lookup on the same table must still read (a failed lookup stops the run).
    const failing = (table) => {
      const chain = conn(table);
      if (table !== 'day_replan_plans') return chain;
      return new Proxy(chain, { get: (target, prop) => (prop === 'insert' ? () => Promise.reject(new Error('disk full')) : target[prop]) });
    };
    failing.raw = conn.raw;
    const out = await runDayReplanIfEnabled({ now: NOW, conn: failing });
    expect(out.status).toBe('completed_with_errors');
    expect(out.failed).toEqual([{ date: TOMORROW, technician_id: TECH, reason: 'PLAN_FAILED' }]);
  });
});

describe('movable or fixed', () => {
  const base = () => ({
    dateStr: TOMORROW,
    now: NOW,
    visitCounts: new Map(),
    customerCounts: new Map(),
    sent24: new Set(),
  });
  const stop = (extra = {}) => ({ id: 's1', status: 'confirmed', window_start: '09:00:00', visit_id: null, customer_id: 'c1', ...extra });

  test('a plain confirmed or pending visit more than 24.25 h away may move', () => {
    expect(_internals.fixedReason(stop(), base())).toBeNull();
    expect(_internals.fixedReason(stop({ status: 'pending' }), base())).toBeNull();
  });

  test('the 24.25 hour boundary: exactly 24.25 h out is fixed, a minute more may move', () => {
    // 09:00 ET on 2026-11-04 is 14:00Z.
    const exactly = new Date('2026-11-03T13:45:00Z');
    const aMinuteMore = new Date('2026-11-03T13:44:00Z');
    expect(_internals.fixedReason(stop(), { ...base(), now: exactly })).toBe('within_24h');
    expect(_internals.fixedReason(stop(), { ...base(), now: aMinuteMore })).toBeNull();
    expect(_internals.LOCK_HOURS).toBe(24.25);
  });

  test('a sent 24-hour reminder fixes the visit', () => {
    expect(_internals.fixedReason(stop(), { ...base(), sent24: new Set(['s1']) })).toBe('reminder_24h_sent');
  });

  test('a staff lock, an exclusion, a hold, another status and a grouped visit are all fixed; non-grouped same-customer stops are not', () => {
    expect(_internals.fixedReason(stop({ auto_dispatch_locked: true }), base())).toBe('staff_lock');
    expect(_internals.fixedReason(stop({ auto_dispatch_excluded: true }), base())).toBe('staff_lock');
    expect(_internals.fixedReason(stop({ reservation_expires_at: new Date() }), base())).toBe('hold');
    expect(_internals.fixedReason(stop({ status: 'dispatched' }), base())).toBe('status');
    expect(_internals.fixedReason(stop({ visit_id: 'v1' }), { ...base(), visitCounts: new Map([['v1', 2]]) })).toBe('grouped');
    expect(_internals.fixedReason(stop({ visit_id: 'v1' }), { ...base(), visitCounts: new Map([['v1', 1]]) })).toBeNull();
    // Default (e.g. booking-make-room) preserves same_customer; day-replan opts in via allowSameTechSameCustomer.
    expect(_internals.fixedReason(stop(), { ...base(), customerCounts: new Map([['c1', 2]]) })).toBe('same_customer');
    expect(_internals.fixedReason(stop({ technician_id: 't1' }), {
      ...base(),
      allowSameTechSameCustomer: true,
      customerCounts: new Map([['c1', 2]]),
      allRows: [stop({ id: 's1', technician_id: 't1', customer_id: 'c1' }), stop({ id: 's2', technician_id: 't1', customer_id: 'c1' })],
    })).toBeNull();
    expect(_internals.fixedReason(stop({ technician_id: 't1' }), {
      ...base(),
      allowSameTechSameCustomer: true,
      allRows: [stop({ id: 's1', technician_id: 't1', customer_id: 'c1' }), stop({ id: 's2', technician_id: 't2', customer_id: 'c1' })],
    })).toBe('same_customer');
  });

  test('a booking still waiting for the office review keeps its time; once confirmed it may move', () => {
    const { OFFICE_REVIEW_PENDING_SOURCE_ACTIONS } = require('../services/call-booking-source-actions');
    for (const action of OFFICE_REVIEW_PENDING_SOURCE_ACTIONS) {
      expect(_internals.fixedReason(stop({ source_action: action, status: 'pending', customer_confirmed: false }), base())).toBe('office_review_pending');
      expect(_internals.fixedReason(stop({ source_action: action, customer_confirmed: true }), base())).toBeNull();
    }
    expect(_internals.fixedReason(stop({ source_action: 'admin_booking' }), base())).toBeNull();
  });

  test('first visits, one-time visits and hand-placed visits are not locked by kind', () => {
    expect(_internals.fixedReason(stop({ service_type: 'One-Time Pest Control Service', is_recurring: false }), base())).toBeNull();
  });
});

describe('close-gaps measurement (owner 2026-11-18): measured on every plan row, changes nothing', () => {
  beforeEach(() => { process.env.GATE_DAY_REPLAN = 'shadow'; });
  const record = (insert) => JSON.parse(insert.row.close_gaps);

  test('a day the drive rule refuses and the pack rule takes is the pack plan: reason packed, its hour changes, p1 matching (owner 2026-11-22)', async () => {
    // Three stops side by side at 8 AM, 11 AM and 3 PM: the same drive in any hour order, so only the hours move.
    const rows = [row('a', 0.020, 8), row('b', 0.021, 11), row('c', 0.022, 15)];
    const { conn, inserts, calls } = fakeConn({ stopsByDate: { [TOMORROW]: rows } });
    const out = await runDayReplanIfEnabled({ now: NOW, conn });
    expect(inserts).toHaveLength(1);
    const plan = inserts[0].row;
    expect(plan).toMatchObject({ accepted: true, reason: 'packed' });
    const rec = record(inserts[0]);
    expect(rec.v).toBe(2);
    // The plan is the pack plan (ends earliest at no extra drive), not the drive-best one.
    expect(rec.p1).toMatchObject({ plan: 'pack', wouldAccept: true, reason: 'bigger_block' });
    expect(rec.p1.lunchLost).toBeUndefined();
    expect(rec.p1.endSavedMin).toBeGreaterThanOrEqual(30);
    expect(rec.p1.packed.driveMin).toBeLessThanOrEqual(rec.now.driveMin);
    expect(rec.p1.packed.endMin).toBeLessThan(rec.now.endMin);
    expect(rec.p1.packed.biggestMin).toBeGreaterThanOrEqual(rec.now.biggestMin + 30);
    expect(rec.p1.packed.slots).toBeGreaterThan(rec.now.slots);
    // `packed` is the plan the live apply writes: here the pack plan.
    expect(rec.packed).toEqual(rec.p1.packed);
    const byId = (list) => [...list].sort((x, y) => x.id.localeCompare(y.id));
    expect(rec.p1.changes.map((c) => c.id).sort()).toEqual(['b', 'c']);
    expect(byId(JSON.parse(plan.changes))).toEqual(byId(rec.p1.changes));
    for (const c of JSON.parse(plan.changes)) expect(c.to < c.from).toBe(true);
    expect(plan.planned_drive_min).toBeLessThanOrEqual(plan.current_drive_min);
    expect(plan.planned_end_min).toBeLessThan(plan.current_end_min);
    expect(plan.saved_min).toBe(plan.current_drive_min - plan.planned_drive_min);
    expect(rec.gaps.map((g) => [g.before, g.why])).toEqual([['b', null], ['c', null]]);
    expect(rec).not.toHaveProperty('p2');
    expect(rec.s1).toEqual([]);
    // The run counts the packed day.
    expect(out).toMatchObject({ days: 1, accepted: 1, packed: 1, changedVisits: 2 });
    expect(out.plans[0].packed).toBe(true);
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('packed=1'));
    // Shadow: the run never wrote a visit.
    expect(calls.filter(([table, op]) => table === 'scheduled_services' && ['update', 'insert', 'del'].includes(op))).toEqual([]);
  });

  test('P1 accepts a pack plan that finishes at least 30 min earlier with zero extra drive even when biggest open block grows under 30 min', async () => {
    // 10:00 (fixed), 11:00 (fixed), and 14:00 (movable) side-by-side:
    // As booked: start 08:00-10:00 (120m), wait 12:00-14:00 (~120m), tail 15:00-17:00 (120m) -> biggest ~120m.
    // Wait: pulling 14:00 -> 12:00 makes tail 13:00-17:00 (240m, bigger_block).
    // To keep biggest block unchanged while finishing 60 min earlier:
    // 11:00 (fixed) and 13:00 (movable), with a 15:00-17:00 schedule block!
    // As booked: start 08:00-11:00 (180m), wait 12:00-13:00 (~60m), tail 14:00-15:00 (60m) -> biggest 180m.
    // Packed (13:00 -> 12:00): start 08:00-11:00 (180m), tail 13:00-15:00 (120m) -> biggest STILL 180m (gainMin = 0),
    // while endMin drops by 60 min (endSavedMin = 60 >= 30) with zero extra drive -> accepted as ends_earlier!
    const rows = [
      row('a', 0.020, 11, { auto_dispatch_locked: true }),
      row('b', 0.021, 13),
    ];
    const blocks = [{ id: 'blk-pm', technician_id: TECH, start_time: '15:00:00', end_time: '17:00:00', block_type: 'blocked' }];
    const { conn, inserts } = fakeConn({ stopsByDate: { [TOMORROW]: rows }, blocks });
    const out = await runDayReplanIfEnabled({ now: NOW, conn });
    expect(inserts).toHaveLength(1);
    const plan = inserts[0].row;
    expect(plan).toMatchObject({ accepted: true, reason: 'packed' });
    const rec = record(inserts[0]);
    expect(rec.p1).toMatchObject({ plan: 'pack', wouldAccept: true, reason: 'ends_earlier' });
    expect(rec.p1.gainMin).toBeLessThan(30);
    expect(rec.p1.endSavedMin).toBeGreaterThanOrEqual(30);
    expect(JSON.parse(plan.changes)).toEqual([{ id: 'b', from: '13:00', to: '08:00' }]);
    expect(out).toMatchObject({ days: 1, accepted: 1, packed: 1, changedVisits: 1 });
  });

  test('a booking replay that fails does not take the packed day\'s record with it: the plan, its P1 and its figures stay, s1 is null', async () => {
    require('../services/day-replan/close-gaps').replayRecentBookings.mockImplementationOnce(() => { throw new Error('replay boom'); });
    const rows = [row('a', 0.020, 8), row('b', 0.021, 11), row('c', 0.022, 15)];
    const { conn, inserts } = fakeConn({ stopsByDate: { [TOMORROW]: rows } });
    const out = await runDayReplanIfEnabled({ now: NOW, conn });
    expect(out).toMatchObject({ status: 'completed', accepted: 1, packed: 1 });
    expect(inserts[0].row).toMatchObject({ accepted: true, reason: 'packed' });
    const rec = record(inserts[0]);
    expect(rec.p1).toMatchObject({ plan: 'pack', wouldAccept: true });
    // The morning notification reads the written day from these figures.
    expect(rec.now).toBeTruthy();
    expect(rec.packed).toEqual(rec.p1.packed);
    expect(rec.s1).toBeNull();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('the booking replay failed (replay boom)'));
  });

  test('the pack plan is simulated with the day\'s schedule blocks, as the drive-best plan is (Codex #7935)', async () => {
    const { planSims } = require('../services/day-replan/close-gaps');
    planSims.mockClear();
    const rows = [row('a', 0.020, 8), row('b', 0.021, 11), row('c', 0.022, 15)];
    const block = { id: 'blk', technician_id: TECH, start_time: '12:00:00', end_time: '13:00:00', block_type: 'blocked' };
    const { conn, inserts } = fakeConn({ stopsByDate: { [TOMORROW]: rows }, blocks: [block] });
    await runDayReplanIfEnabled({ now: NOW, conn });
    expect(record(inserts[0]).p1.plan).toBe('pack');
    // The drive-best plan, the pack plan, and the record of the plan the night writes (the pack plan again).
    expect(planSims).toHaveBeenCalledTimes(3);
    for (const [args] of planSims.mock.calls) expect(args.blocks).toEqual([expect.objectContaining({ startMin: 720, endMin: 780 })]);
  });

  describe('every refusal leaves the drive plan, with the drive rule\'s reason, and records why P1 refused', () => {
    const { packVerdict } = require('../services/day-replan/close-gaps');
    const actualPlanDay = jest.requireActual('../services/day-replan/planner').planDay;
    // Two stops near the office then two far ones: the booked order is already the shortest, so the drive rule refuses.
    const nearFar = () => [row('a', 0.02, 8), row('b', 0.03, 9), row('c', 0.30, 10), row('d', 0.31, 11)];
    // The first planDay call is the drive plan (real); the second is the pack plan, rewritten by `pack`.
    const withPack = (pack) => {
      planDay.mockImplementationOnce((input) => actualPlanDay(input));
      planDay.mockImplementationOnce((input) => {
        const real = actualPlanDay(input);
        return { ...real, best: { ...real.best, ...pack(real) } };
      });
    };
    const run = async () => {
      const { conn, inserts } = fakeConn({ stopsByDate: { [TOMORROW]: nearFar() } });
      const out = await runDayReplanIfEnabled({ now: NOW, conn });
      return { out, plan: inserts[0].row, p1: record(inserts[0]).p1, rec: record(inserts[0]) };
    };
    const refused = ({ out, plan, p1 }, reason) => {
      expect(plan).toMatchObject({ accepted: false, reason: 'saving_below_floor', changes: '[]' });
      expect(p1).toMatchObject({ plan: 'pack', wouldAccept: false, reason, changes: [] });
      expect(out).toMatchObject({ accepted: 0, packed: 0, changedVisits: 0 });
      expect(out.plans[0]).not.toHaveProperty('packed');
    };
    // Far stops first, then the near ones: more drive than the booked order.
    const alternating = { order: ['a', 'c', 'b', 'd'], slots: { a: 480, c: 600, b: 660, d: 720 } };

    test('small_gain: nothing can start earlier, the pack plan changes no hour (real planner)', async () => {
      refused(await run(), 'small_gain');
    });

    test('more_drive', async () => {
      withPack(() => alternating);
      refused(await run(), 'more_drive');
    });

    test('ends_later', async () => {
      withPack(() => ({ order: ['a', 'b', 'c', 'd'], slots: { a: 480, b: 540, c: 600, d: 900 } }));
      refused(await run(), 'ends_later');
    });

    test('promise_missed: every stop at 8 AM reaches the last ones long after their window', async () => {
      withPack(() => ({ order: ['a', 'b', 'c', 'd'], slots: { a: 480, b: 480, c: 480, d: 480 } }));
      refused(await run(), 'promise_missed');
    });

    test('app_sim_rejects: P1 would accept, but the app\'s own simulation sees more drive', async () => {
      packVerdict.mockImplementationOnce(() => ({ wouldAccept: true, reason: 'bigger_block', gainMin: 45 }));
      withPack(() => alternating);
      const result = await run();
      refused(result, 'app_sim_rejects');
      expect(result.p1.gainMin).toBe(45);
    });

    test('no_hour_change: P1 would accept a plan that changes no hour; the writer has nothing to write, so it is not the plan', async () => {
      packVerdict.mockImplementationOnce(() => ({ wouldAccept: true, reason: 'bigger_block', gainMin: 30 }));
      // The pack plan is the booked order at the booked hours.
      withPack(() => ({ order: ['a', 'b', 'c', 'd'], slots: { a: 480, b: 540, c: 600, d: 660 } }));
      const result = await run();
      refused(result, 'no_hour_change');
      expect(result.p1.gainMin).toBe(30);
    });

    test('a pack step that throws leaves the drive plan, logs a warning and the run continues', async () => {
      planDay.mockImplementationOnce((input) => actualPlanDay(input));
      planDay.mockImplementationOnce(() => { throw new Error('pack boom'); });
      const { conn, inserts } = fakeConn({ stopsByDate: { [TOMORROW]: nearFar() } });
      const out = await runDayReplanIfEnabled({ now: NOW, conn });
      expect(out).toMatchObject({ status: 'completed', days: 1, accepted: 0, packed: 0, failed: [] });
      expect(inserts).toHaveLength(1);
      expect(inserts[0].row).toMatchObject({ accepted: false, reason: 'saving_below_floor' });
      // The close-gaps record is still written, with no P1 record.
      const rec = record(inserts[0]);
      expect(rec.now).toBeTruthy();
      expect(rec.p1).toBeNull();
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('the pack plan failed (pack boom)'));
    });
  });

  test('a day the drive rule takes never computes P1: the drive-best plan is the one the live rule writes', async () => {
    const { planSims } = require('../services/day-replan/close-gaps');
    planSims.mockClear();
    const { conn, inserts } = fakeConn({ stopsByDate: { [TOMORROW]: zigzagRows() } });
    await runDayReplanIfEnabled({ now: NOW, conn });
    expect(inserts[0].row.accepted).toBe(true);
    expect(inserts[0].row.reason).toBe('accepted');
    expect(record(inserts[0]).p1).toMatchObject({ plan: 'drive', wouldAccept: false, reason: 'drive_rule_accepts', changes: [] });
    expect(planSims).toHaveBeenCalledTimes(1);
    // One planner call only: the pack plan (packAllowanceMin 0) is never computed for a drive-accepted day.
    expect(planDay).toHaveBeenCalledTimes(1);
    expect(planDay.mock.calls[0][0].options.packAllowanceMin).toBeUndefined();
  });

  test('a stop booked in the last 24 hours is replayed over its day\'s hours', async () => {
    const rows = [row('a', 0.020, 8), row('n', 0.021, 14, { created_at: new Date(NOW.getTime() - 2 * 3600 * 1000).toISOString(), source_action: 'online_booking', recurring_parent_id: null })];
    const { conn, inserts } = fakeConn({ stopsByDate: { [TOMORROW]: rows } });
    await runDayReplanIfEnabled({ now: NOW, conn });
    const [replay] = record(inserts[0]).s1;
    expect(replay).toMatchObject({ id: 'n', source: 'online_booking', booked: { start: '14:00' } });
    // 8 AM is held by stop a (the planner's occupancy rule), so the first free hour is 9.
    expect(replay.s1.start).toBe('09:00');
    expect(replay.differs).toBe(true);
  });

  test('the day\'s stops carry recurring_parent_id, so a series visit is never replayed as a booking', async () => {
    const recent = new Date(NOW.getTime() - 2 * 3600 * 1000).toISOString();
    const rows = [row('a', 0.020, 8), row('n', 0.021, 14, { created_at: recent, is_recurring: true, recurring_parent_id: 'root-1' })];
    const { conn, inserts, selects } = fakeConn({ stopsByDate: { [TOMORROW]: rows } });
    await runDayReplanIfEnabled({ now: NOW, conn });
    const stopSelect = selects.find(([table, cols]) => table === 'scheduled_services' && cols.includes('scheduled_services.window_start'));
    expect(stopSelect[1]).toContain('scheduled_services.recurring_parent_id');
    expect(JSON.parse(inserts[0].row.close_gaps).s1).toEqual([]);
  });

  test('a measurement failure leaves close_gaps null and the plan row is written anyway', async () => {
    require('../services/day-replan/close-gaps').openTime.mockImplementationOnce(() => { throw new Error('boom'); });
    const { conn, inserts } = fakeConn({ stopsByDate: { [TOMORROW]: zigzagRows() } });
    const out = await runDayReplanIfEnabled({ now: NOW, conn });
    expect(out.status).toBe('completed');
    expect(inserts).toHaveLength(1);
    expect(inserts[0].row).toMatchObject({ accepted: true, close_gaps: null });
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('close-gaps measurement failed (boom)'));
  });
});

describe('schedule blocks', () => {
  test('loadBlocks drops a block with no valid span; keepInvalid keeps every block, as dispatch reads them', async () => {
    const rows = [{ id: 1, start_time: '10:00:00', end_time: '10:00:00' }, { id: 2, start_time: '12:00:00', end_time: '13:00:00' }];
    const query = { where: () => query, whereNot: () => query, select: async () => rows };
    const conn = () => query;
    expect(await _internals.loadBlocks(conn, '2026-11-23', 'tech-1')).toEqual([{ startMin: 720, endMin: 780 }]);
    expect(await _internals.loadBlocks(conn, '2026-11-23', 'tech-1', { keepInvalid: true }))
      .toEqual([{ startMin: 600, endMin: 600 }, { startMin: 720, endMin: 780 }]);
  });
});

// GATE_TECH_SHIFT_HOURS (D4): the re-plan's day bounds are each technician's shift.
describe('technician shift hours', () => {
  const eligibility = require('../services/technician-eligibility');
  const OTHER_TECH = '00000000-0000-4000-8000-000000000002';
  let load;
  const shifts = (byTech) => {
    load = jest.spyOn(eligibility, 'loadTechShifts').mockImplementation(async () => (techId, date) => (date === TOMORROW ? byTech[techId] || null : null));
  };
  const run = async (rows = zigzagRows()) => {
    process.env.GATE_DAY_REPLAN = 'shadow';
    const { conn, inserts } = fakeConn({ stopsByDate: { [TOMORROW]: rows } });
    const out = await runDayReplanIfEnabled({ now: NOW, conn });
    return { out, inserts, conn, options: planDay.mock.calls[0]?.[0].options };
  };
  afterEach(() => { if (load) load.mockRestore(); load = null; });

  test('a shift sets the day: it opens at the first whole hour inside the shift and closes at the shift end', async () => {
    shifts({ [TECH]: { startMin: 9 * 60 + 30, endMin: 15 * 60, source: 'roster' } });
    const { options, conn } = await run();
    expect(options).toMatchObject({ firstHour: 10, closeMin: 15 * 60, closeByWork: true });
    expect(load).toHaveBeenCalledTimes(1);
    expect(load).toHaveBeenCalledWith(conn, { now: NOW });
  });

  test('a shift on the hour opens at that hour; a shift wider than the night pass\'s day does not widen it', async () => {
    shifts({ [TECH]: { startMin: 9 * 60, endMin: 16 * 60 + 30, source: 'roster' } });
    expect((await run()).options).toMatchObject({ firstHour: 9, closeMin: 16 * 60 + 30 });
    load.mockRestore();
    jest.clearAllMocks();
    shifts({ [TECH]: { startMin: 6 * 60, endMin: 20 * 60, source: 'roster' } });
    expect((await run()).options).toMatchObject({ firstHour: 8, closeMin: 17 * 60 });
  });

  test('no set hours, or another technician\'s, leave the night pass\'s day', async () => {
    shifts({ [OTHER_TECH]: { startMin: 10 * 60, endMin: 12 * 60, source: 'roster' } });
    const { options } = await run();
    expect(options).toMatchObject({ firstHour: 8, closeMin: 17 * 60 });
    expect(options).not.toHaveProperty('closeByWork');
  });

  test('a stop the office placed outside the shift keeps its hour, though an hour inside the shift is free', async () => {
    // The shift ends at 11:00. The 13:00 stop is outside it; 10:00 inside the shift is free.
    shifts({ [TECH]: { startMin: 8 * 60, endMin: 11 * 60, source: 'roster' } });
    const rows = [row('a', 0.30, 8), row('b', 0.02, 9), row('late', 0.31, 13)];
    const { out, inserts } = await run(rows);
    expect(out.status).toBe('completed');
    const plan = inserts[0].row;
    expect(JSON.parse(plan.fixed)).toEqual([{ id: 'late', why: 'outside_shift' }]);
    expect(JSON.parse(plan.changes).some((change) => change.id === 'late')).toBe(false);
    // Every hour the plan writes is inside the shift.
    for (const change of JSON.parse(plan.changes)) expect(change.to < '11:00').toBe(true);
    // A stop with its own fixed reason keeps that reason in the list.
    jest.clearAllMocks();
    const locked = await run([row('a', 0.30, 8), row('b', 0.02, 9), row('late', 0.31, 13, { auto_dispatch_locked: true })]);
    const [fixed] = JSON.parse(locked.inserts[0].row.fixed);
    expect(fixed.id).toBe('late');
    expect(fixed.why).not.toBe('outside_shift');
  });

  test('outsideShift: the block is the longer of the window and the work; another fixed reason comes first', () => {
    const shift = { startMin: 8 * 60, endMin: 11 * 60 };
    const { outsideShift } = _internals;
    expect(outsideShift(row('a', 0, 10), shift)).toBeNull();
    expect(outsideShift(row('a', 0, 8), shift)).toBeNull();
    expect(outsideShift(row('a', 0, 7), shift)).toBe('outside_shift');
    expect(outsideShift(row('a', 0, 11), shift)).toBe('outside_shift');
    expect(outsideShift(row('a', 0, 10, { estimated_duration_minutes: 61 }), shift)).toBe('outside_shift');
    expect(outsideShift(row('a', 0, 10, { window_start: null }), shift)).toBe('outside_shift');
    expect(outsideShift(row('a', 0, 13), null)).toBeNull();
    // An end the minute rule cannot read exactly (seconds) is outside: the stop is not moved.
    expect(outsideShift(row('a', 0, 10, { window_end: '11:00:30' }), shift)).toBe('outside_shift');
    // The planner stop carries the longest stored length of its rows.
    expect(_internals.plannerStop([{ row: row('a', 0, 10, { estimated_duration_minutes: 75 }), why: null, pref: null }]).storedMin).toBe(75);
  });

  test('a failed read of the hours plans nothing', async () => {
    load = jest.spyOn(eligibility, 'loadTechShifts').mockRejectedValue(new Error('synthetic read failure'));
    const { out, inserts } = await run();
    expect(out.status).toBe('failed');
    expect(inserts).toEqual([]);
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('shift hours (synthetic read failure); nothing planned'));
  });

  test('techDayEnv: the same object with no shift; boundsOf reads the plan\'s own bounds', () => {
    const env = { openMin: 480, closeMin: 1020, departureMin: 450, techBlind: true, shiftOf: (techId) => (techId === TECH ? { startMin: 541, endMin: 900 } : null) };
    expect(_internals.techDayEnv(env, OTHER_TECH, TOMORROW)).toBe(env);
    expect(_internals.techDayEnv({ ...env, shiftOf: undefined }, TECH, TOMORROW)).toMatchObject({ openMin: 480, closeMin: 1020 });
    expect(_internals.techDayEnv(env, TECH, TOMORROW)).toMatchObject({ openMin: 600, closeMin: 900, departureMin: 450 });
    const plan = { blocks: [], dayContext: { allRows: [] } };
    expect(_internals.boundsOf(env, { ...plan, openMin: 600, closeMin: 900 }, TECH)).toMatchObject({ openMin: 600, closeMin: 900 });
    expect(_internals.boundsOf(env, plan, TECH)).toMatchObject({ openMin: 480, closeMin: 1020 });
  });

  test('the plan carries the day\'s bounds when a shift set them, and none when it did not', async () => {
    const rows = zigzagRows();
    const { conn } = fakeConn({ stopsByDate: { [TOMORROW]: rows } });
    const dayContext = await _internals.loadDayContext(conn, TOMORROW, NOW);
    const env = { openMin: 480, closeMin: 1020, departureMin: 450, techBlind: true, techHomes: new Map(), shiftOf: () => ({ startMin: 541, endMin: 900 }) };
    const held = await _internals.computeTechDay(conn, env, { dateStr: TOMORROW, techId: TECH, rows, dayContext });
    expect(held).toMatchObject({ openMin: 600, closeMin: 900 });
    const free = await _internals.computeTechDay(conn, { ...env, shiftOf: () => null }, { dateStr: TOMORROW, techId: TECH, rows, dayContext });
    expect('openMin' in free || 'closeMin' in free).toBe(false);
  });

  test('gate off: the real reader reads nothing and the day is the night pass\'s', async () => {
    delete process.env.GATE_TECH_SHIFT_HOURS;
    const { options, out } = await run();
    expect(out).toMatchObject({ status: 'completed', days: 1 });
    expect(options).toMatchObject({ firstHour: 8, closeMin: 17 * 60 });
  });
});

describe('mixed-morning dryMorningClass plumbing (owner 2026-12-14)', () => {
  beforeEach(() => { jest.clearAllMocks(); });

  test('loadPrefWithSource returns dryClass for live dry_time stops and omits it for proof or customer times', async () => {
    const baseRow = { id: 's1', customer_id: 'c1', service_type: 'Lawn Care', service_key_snapshot: 'lawn_care', property_id: 'p1' };
    getCustomerSchedulingPreferences.mockResolvedValueOnce({
      preferred_time_window: null,
      dry_time: { mode: 'true', class: 'long', customer_time: false, window_key: 'dry_long' },
    });
    await expect(_internals.loadPrefWithSource({}, baseRow)).resolves.toEqual({
      pref: { startMin: 480, endMin: 600 }, source: 'dry_time', dryClass: 'long',
    });

    getCustomerSchedulingPreferences.mockResolvedValueOnce({
      preferred_time_window: null,
      dry_time: { mode: 'true', class: 'short', customer_time: false, window_key: 'dry_short' },
    });
    await expect(_internals.loadPrefWithSource({}, { ...baseRow, service_type: 'Pest Control' })).resolves.toEqual({
      pref: { startMin: 480, endMin: 720 }, source: 'dry_time', dryClass: 'short',
    });

    // Proof mode never sets dryClass.
    getCustomerSchedulingPreferences.mockResolvedValueOnce({
      preferred_time_window: null,
      dry_time: { mode: 'proof', class: 'long', customer_time: false, window_key: 'dry_long' },
    });
    await expect(_internals.loadPrefWithSource({}, baseRow)).resolves.toEqual({
      pref: null, source: null, dryClass: null,
    });

    // Explicit customer time never sets dryClass.
    getCustomerSchedulingPreferences.mockResolvedValueOnce({
      preferred_time_window: { startMin: 600, endMin: 720 },
      dry_time: { mode: 'true', class: 'long', customer_time: true, window_key: 'dry_long' },
    });
    await expect(_internals.loadPrefWithSource({}, baseRow)).resolves.toEqual({
      pref: { startMin: 600, endMin: 720 }, source: 'customer', dryClass: null,
    });
  });

  test('plannerStop stamps dryMorningClass only on movable non-customer-timed stops and preserves it across dry relaxation', () => {
    const mkRow = (id, hour = 9) => ({
      id,
      customer_id: `c-${id}`,
      property_id: `p-${id}`,
      lat: 27.4,
      lng: -82.4,
      window_start: `${String(hour).padStart(2, '0')}:00`,
      window_end: `${String(hour + 1).padStart(2, '0')}:00`,
      estimated_duration_minutes: 30,
      service_type: 'Lawn Care',
    });

    const movableLong = _internals.plannerStop([{ row: mkRow('a'), why: null, pref: { startMin: 480, endMin: 600 }, prefSource: 'dry_time', dryClass: 'long' }]);
    expect(movableLong.dryMorningClass).toBe('long');

    const fixedLong = _internals.plannerStop([{ row: mkRow('b'), why: 'locked', pref: { startMin: 480, endMin: 600 }, prefSource: 'dry_time', dryClass: 'long' }]);
    expect(fixedLong).not.toHaveProperty('dryMorningClass');

    const customerTimed = _internals.plannerStop([{ row: mkRow('c'), why: null, pref: { startMin: 600, endMin: 720 }, prefSource: 'customer', dryClass: 'long' }]);
    expect(customerTimed).not.toHaveProperty('dryMorningClass');

    // Co-visit with both long and short takes 'long' so the combined stop gets lawn-morning priority.
    const coVisit = _internals.plannerStop([
      { row: mkRow('d1'), why: null, pref: { startMin: 480, endMin: 720 }, prefSource: 'dry_time', dryClass: 'short' },
      { row: mkRow('d2'), why: null, pref: { startMin: 480, endMin: 600 }, prefSource: 'dry_time', dryClass: 'long' },
    ]);
    expect(coVisit.dryMorningClass).toBe('long');

    // Dry-time relaxation drops pref on dry_time entries but keeps dryClass intact.
    const relaxed = _internals.relaxDryTimeEntries([
      { row: mkRow('e'), why: null, pref: { startMin: 480, endMin: 600 }, prefSource: 'dry_time', dryClass: 'long' },
    ], { toldStart: new Map() });
    expect(relaxed[0].pref).toBeNull();
    expect(relaxed[0].dryClass).toBe('long');
    expect(_internals.plannerStop(relaxed).dryMorningClass).toBe('long');
  });
});
