/**
 * Part 1 Auto-Dispatch Stop-Number Hygiene & Unified 4:40 AM Locks (owner 2026-11-29):
 * 1. 14-day route_order horizon (days 15+ stay NULL across writers).
 * 2. effectiveDayOrder clock-order fallback on partly numbered or clock-inverted days
 *    (preserving route_order as same-hour tiebreak for Shared Arrival Windows).
 * 3. Unified aggressive 4:40 AM locks (person_placed & told-hour +0..+2 hr stay fixed;
 *    un-told online/first/one-time visits move freely).
 * 4. Soft morning dry_time fallback when 5+ outdoor stops make 1-stop/hr day-replan
 *    infeasible (keeps real customer app preferences and told-hour bands hard).
 * 5. repairStaleDayOrder repairs inverted/partial stop numbers inside days 1-14 with 0 hour changes.
 */
const {
  ROUTE_ORDER_HORIZON_DAYS,
  routeOrderHorizonCutoff,
  isBeyondRouteOrderHorizon,
  isWithinRouteOrderHorizon,
  routeOrderValueForDate,
} = require('../services/scheduling/route-order-horizon');
const { effectiveDayOrder, staleOrderReasons } = require('../services/route-reorder-window-fit');

describe('route-order-horizon (14-day cutoff)', () => {
  const NOW = new Date('2026-11-29T19:00:00-05:00'); // 2026-11-29 ET

  test('days 0..14 ET are within horizon; day 15+ ET are beyond horizon', () => {
    expect(ROUTE_ORDER_HORIZON_DAYS).toBe(14);
    expect(routeOrderHorizonCutoff(NOW)).toBe('2026-12-13');
    expect(isWithinRouteOrderHorizon('2026-11-29', NOW)).toBe(true);
    expect(isWithinRouteOrderHorizon('2026-12-13', NOW)).toBe(true);
    expect(isBeyondRouteOrderHorizon('2026-12-13', NOW)).toBe(false);
    expect(isBeyondRouteOrderHorizon('2026-12-14', NOW)).toBe(true);
    expect(isBeyondRouteOrderHorizon('2027-01-15', NOW)).toBe(true);
    expect(isWithinRouteOrderHorizon('2026-12-14', NOW)).toBe(false);
  });

  test('routeOrderValueForDate keeps order inside 14 days and returns null on days 15+', () => {
    expect(routeOrderValueForDate('2026-12-10', 3, NOW)).toBe(3);
    expect(routeOrderValueForDate('2026-12-13', 1, NOW)).toBe(1);
    expect(routeOrderValueForDate('2026-12-14', 1, NOW)).toBeNull();
    expect(routeOrderValueForDate('2026-12-29', 4, NOW)).toBeNull();
    expect(routeOrderValueForDate('2026-12-10', null, NOW)).toBeNull();
    expect(routeOrderValueForDate(null, 2, NOW)).toBe(2);
  });
});

describe('effectiveDayOrder (clock-order fallback with same-hour tiebreak)', () => {
  const stop = (id, hour, routeOrder, extra = {}) => ({
    id,
    window_start: hour ? `${hour}:00` : null,
    window_end: hour ? `${String(Number(hour.slice(0, 2)) + 1).padStart(2, '0')}:00:00` : null,
    route_order: routeOrder,
    created_at: '2026-11-01T12:00:00Z',
    ...extra,
  });

  test('clean numbered day keeps stored route_order', () => {
    const rows = [
      stop('b', '09:00', 2),
      stop('a', '09:00', 1),
      stop('c', '10:00', 3),
    ];
    expect(staleOrderReasons(rows)).toEqual([]);
    expect(effectiveDayOrder(rows).map((r) => r.id)).toEqual(['a', 'b', 'c']);
  });

  test('partly numbered day falls back to clock order and preserves same-hour route_order tiebreak', () => {
    // New online 09:00 booking has route_order=null; two 10:00 stops share an hour with #2 ahead of #1 by id.
    const rows = [
      stop('s10b', '10:00', 1),
      stop('s10a', '10:00', 2),
      stop('s11', '11:00', 3),
      stop('new9', '09:00', null),
    ];
    expect(staleOrderReasons(rows)).toContain('null');
    expect(effectiveDayOrder(rows).map((r) => r.id)).toEqual(['new9', 's10b', 's10a', 's11']);
  });

  test('clock-inverted day falls back to ascending clock order (fixing #7 15:00 before #8 14:00)', () => {
    const rows = [
      stop('s08', '08:00', 1),
      stop('s15', '15:00', 7),
      stop('s14', '14:00', 8),
      stop('s11', '11:00', 4),
    ];
    expect(staleOrderReasons(rows)).toContain('inversion');
    expect(effectiveDayOrder(rows).map((r) => r.id)).toEqual(['s08', 's11', 's14', 's15']);
  });
});

describe('day-replan Part 1: unified locks, soft dry_time fallback, and stale-order repair', () => {
  const { _internals } = require('../services/day-replan');
  const NOW = new Date('2026-11-29T12:00:00Z');
  const TOMORROW = '2026-11-30';

  test('unifiedNightLocks frees un-told set_time and first_or_one_time while keeping person_placed and told-hour locks', () => {
    const baseCtx = {
      dateStr: TOMORROW,
      now: NOW,
      visitCounts: new Map(),
      customerCounts: new Map(),
      sent24: new Set(),
      toldLock: true,
      unifiedNightLocks: true,
      askRecorded: true,
      setTime: new Map([['s1', 'set_time']]),
      told: new Set(),
      dayTold: new Set(['s1']),
      personPlaced: new Set(),
      toldStart: new Map(),
      toldCap: new Map(),
    };
    const oneTimeRow = {
      id: 's1',
      status: 'confirmed',
      window_start: '10:00:00',
      visit_id: null,
      customer_id: 'c1',
      is_recurring: false,
      recurring_parent_id: null,
    };
    // Un-told one-time / legacy set_time is now movable under unifiedNightLocks.
    expect(_internals.fixedReason(oneTimeRow, baseCtx)).toBeNull();
    // Explicit person_placed (asked time / Waves Assessment) stays locked EVEN when dayTold is set.
    expect(_internals.fixedReason(oneTimeRow, { ...baseCtx, personPlaced: new Set(['s1']) })).toBe('person_placed');
    // Unread personPlaced fails closed.
    expect(_internals.fixedReason(oneTimeRow, { ...baseCtx, personPlaced: undefined })).toBe('person_placed');
    // Told hour stays locked outside +0..+2 hr slide, and allowed inside +0..+2 hr slide.
    expect(_internals.fixedReason(oneTimeRow, { ...baseCtx, told: new Set(['s1']) })).toBe('time_told');
    expect(_internals.fixedReason(oneTimeRow, {
      ...baseCtx,
      told: new Set(['s1']),
      toldStart: new Map([['s1', 9 * 60]]),
      toldCap: new Map([['s1', 9 * 60]]),
    })).toBeNull();
  });

  test('relaxDryTimeEntries drops only soft dry_time prefs and preserves customer prefs and told-hour bounds', () => {
    const entries = [
      { row: { id: 'dry1', window_start: '10:00:00' }, why: null, pref: { startMin: 480, endMin: 720 }, prefSource: 'dry_time' },
      { row: { id: 'cust1', window_start: '11:00:00' }, why: null, pref: { startMin: 480, endMin: 660 }, prefSource: 'customer' },
      { row: { id: 'toldDry', window_start: '13:00:00' }, why: 'time_told', pref: { startMin: 480, endMin: 720 }, prefSource: 'dry_time' },
    ];
    const dayContext = {
      toldStart: new Map([['toldDry', 13 * 60]]),
      toldCap: new Map([['toldDry', 13 * 60]]),
    };
    const relaxed = _internals.relaxDryTimeEntries(entries, dayContext);
    expect(relaxed[0]).toMatchObject({ why: null, pref: null, prefSource: null });
    expect(relaxed[1]).toMatchObject({ why: null, pref: { startMin: 480, endMin: 660 }, prefSource: 'customer' });
    // Told stop whose dry_time previously conflicted with its 13:00 told window now gets its legal 13:00..15:00 slide band.
    expect(relaxed[2].why).toBeNull();
    expect(relaxed[2].pref).toEqual({ startMin: 13 * 60, endMin: 15 * 60 + 1 });
  });

  test('repairStaleDayOrder repairs inverted stop numbers inside 14 days and skips days 15+ out', async () => {
    const updates = [];
    const rows = [
      { id: 's1', technician_id: 't1', scheduled_date: '2026-12-02', window_start: '08:00:00', window_end: '09:00:00', route_order: 1, status: 'confirmed' },
      { id: 's2', technician_id: 't1', scheduled_date: '2026-12-02', window_start: '15:00:00', window_end: '16:00:00', route_order: 2, status: 'confirmed' },
      { id: 's3', technician_id: 't1', scheduled_date: '2026-12-02', window_start: '14:00:00', window_end: '15:00:00', route_order: 3, status: 'confirmed' },
    ];
    const makeTrx = () => {
      const fn = () => {
        let whereObj = null;
        return {
          where(w) { whereObj = w; return this; },
          whereNotIn() { return this; },
          whereNull() { return this; },
          whereRaw() { return this; },
          async update(patch) { updates.push({ where: whereObj, patch }); return 1; },
        };
      };
      return fn;
    };
    const conn = { transaction: async (cb) => cb(makeTrx()) };
    const rowsWithCoords = rows.map((r) => ({ ...r, lat: 27.43, lng: -82.41 }));
    const hashWithCoords = _internals.versionHash(rowsWithCoords);
    const env = {
      deps: {
        now: () => NOW,
        lockTechDays: jest.fn(async () => true),
        loadDayRows: jest.fn(async () => rowsWithCoords),
      },
    };
    const repaired = await _internals.repairStaleDayOrder(conn, env, {
      dateStr: '2026-12-02', techId: 't1', staleReasons: ['inversion'], hash: hashWithCoords,
    });
    expect(repaired).toBe(true);
    // Clean order: s1 (08:00 -> #1), s3 (14:00 -> #2), s2 (15:00 -> #3)
    expect(updates.map((u) => [u.where.id, u.patch.route_order])).toEqual([['s1', 1], ['s3', 2], ['s2', 3]]);

    // Beyond 14 days (2026-12-20): skipped, zero writes.
    updates.length = 0;
    const skippedFar = await _internals.repairStaleDayOrder(conn, env, {
      dateStr: '2026-12-20', techId: 't1', staleReasons: ['inversion'], hash: hashWithCoords,
    });
    expect(skippedFar).toBe(false);
    expect(updates).toEqual([]);

    // Custom env.runNow (e.g. simulated 2097-06-09 clock): 2097-06-10 is +1 day (inside horizon).
    const futureEnv = {
      runNow: new Date('2097-06-09T12:00:00Z'),
      deps: {
        now: () => NOW,
        lockTechDays: jest.fn(async () => true),
        loadDayRows: jest.fn(async () => rowsWithCoords.map((r) => ({ ...r, scheduled_date: '2097-06-10' }))),
      },
    };
    const futureHash = _internals.versionHash(rowsWithCoords.map((r) => ({ ...r, scheduled_date: '2097-06-10' })));
    const repairedFuture = await _internals.repairStaleDayOrder(conn, futureEnv, {
      dateStr: '2097-06-10', techId: 't1', staleReasons: ['inversion'], hash: futureHash,
    });
    expect(repairedFuture).toBe(true);
    expect(updates.map((u) => [u.where.id, u.patch.route_order])).toEqual([['s1', 1], ['s3', 2], ['s2', 3]]);
  });
});
