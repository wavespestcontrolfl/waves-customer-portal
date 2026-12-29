const { evaluateArrivalPlacement, _internals: { insertsInClockOrder } } = require('../services/scheduling/arrival-route');
const {
  rankCandidates,
  arrivalMarginTooTight,
  MIN_OPTIONAL_ARRIVAL_MARGIN_MINUTES,
} = require('../services/auto-dispatch/move-rules');
const migration = require('../models/migrations/20261129150000_clear_stale_reschedule_escalations');

const TECH = 'tech-1';
const DATE = '2026-12-29';

function stop({ id, start, end, order, lat, lng }) {
  return {
    id,
    scheduled_date: DATE,
    technician_id: TECH,
    window_start: `${start}:00`,
    window_end: `${end}:00`,
    estimated_duration_minutes: 60,
    route_order: order,
    status: 'confirmed',
    lat,
    lng,
  };
}

describe('arrival-route preserveClockOrder and arrivalMarginMinutes', () => {
  test('insertsInClockOrder allows chronological insertions and blocks clock inversions around target', () => {
    const rangeFor = (r) => ({ startMin: Number(r.window_start.slice(0, 2)) * 60 });
    const a = { id: 'a', window_start: '09:00:00' };
    const b = { id: 'b', window_start: '12:00:00' };
    const c = { id: 'c', window_start: '14:00:00' };
    const t = { id: 't', window_start: '13:00:00' };

    expect(insertsInClockOrder([a, b, t, c], 't', rangeFor)).toBe(true);
    expect(insertsInClockOrder([a, b, c, t], 't', rangeFor)).toBe(false);
    expect(insertsInClockOrder([t, a, b, c], 't', rangeFor)).toBe(false);

    // Same-hour ties remain valid.
    const tTie = { id: 't', window_start: '14:00:00' };
    expect(insertsInClockOrder([a, b, c, tTie], 't', rangeFor)).toBe(true);
  });

  test('preserveClockOrder blocks placing a 13:00 candidate after an existing 14:00 stop and reports arrivalMarginMinutes', () => {
    const alleman = stop({ id: 's1', start: '09:00', end: '10:00', order: 1, lat: 27.43, lng: -82.40 });
    const haidon = stop({ id: 's2', start: '12:00', end: '13:00', order: 2, lat: 27.43, lng: -82.41 });
    const devito = stop({ id: 's3', start: '14:00', end: '15:00', order: 3, lat: 27.32, lng: -82.46 });
    const blairTarget = stop({ id: 'target', start: '13:00', end: '14:00', order: null, lat: 27.40, lng: -82.48 });

    const context = {
      date: DATE,
      // The morning before DATE: on the real clock the 09:00 stop is already late once DATE arrives.
      now: new Date('2026-12-28T13:00:00Z'),
      grouped: false,
      preserveCapacity: true,
      insertTarget: true,
      target: blairTarget,
      rows: [alleman, haidon, devito],
    };

    const withClockOrder = evaluateArrivalPlacement(context, {
      windowStart: '13:00',
      windowEnd: '14:00',
      durationMinutes: 60,
      allowInsertion: true,
      preserveExistingOrder: true,
      preserveClockOrder: true,
    });

    expect(withClockOrder.feasible).toBe(true);
    // Target (13:00) must sit ahead of Devito (14:00), never behind it.
    expect(withClockOrder.routeOrder.indexOf('target')).toBeLessThan(withClockOrder.routeOrder.indexOf('s3'));
    expect(typeof withClockOrder.arrivalMarginMinutes).toBe('number');
    const [hh, mm] = withClockOrder.estimatedArrival.split(':').map(Number);
    expect(withClockOrder.arrivalMarginMinutes).toBe(15 * 60 - (hh * 60 + mm));
  });
});

describe('move-rules 15-minute optional arrival buffer', () => {
  const SERVICE = {
    id: 'svc-blair',
    customer_id: 'cust-blair',
    scheduled_date: '2026-12-28',
    window_start: '13:00:00',
    window_end: '14:00:00',
    technician_id: TECH,
    auto_dispatch_change_count: 0,
  };
  const CURRENT = {
    is_current: true,
    date: '2026-12-28',
    start_time: '13:00',
    detour_minutes: 20,
    technician_id: TECH,
  };
  const CURRENT_SCORE = {
    total_score: 64,
    total_without_default_time: 64,
    total_without_dry_time: 60,
    customer_preference_score: 16.67,
    default_time_score: 0,
    dry_time_score: 4.17,
    technician_score: 15,
    workload_score: 5,
  };
  const GOOD_SCORE = {
    total_score: 85,
    total_without_default_time: 85,
    total_without_dry_time: 81,
    customer_preference_score: 16.67,
    default_time_score: 0,
    dry_time_score: 4.17,
    technician_score: 15,
    workload_score: 5,
  };
  const CONFIG = {
    minDayMoveDriveSavingMinutes: 6,
    minScoreImprovement: 15,
    removeStabilityFloor: 20,
  };

  test('arrivalMarginTooTight rejects optional candidates with < 15 min margin and leaves forced or unmeasured candidates allowed', () => {
    expect(MIN_OPTIONAL_ARRIVAL_MARGIN_MINUTES).toBe(15);
    expect(arrivalMarginTooTight({ cand: { arrival_margin_minutes: 8 }, forced: false })).toBe(true);
    expect(arrivalMarginTooTight({ cand: { arrival_margin_minutes: 15 }, forced: false })).toBe(false);
    expect(arrivalMarginTooTight({ cand: { arrival_margin_minutes: undefined }, forced: false })).toBe(false);
    expect(arrivalMarginTooTight({ cand: { arrival_margin_minutes: 8 }, forced: true })).toBe(false);
  });

  test('blocks optional drive moves under 15 min margin with tightArrivalBlocked, prefers >= 15 min fallback, and allows forced repairs', () => {
    const tightCand = { date: '2026-12-29', start_time: '13:00', technician_id: TECH, detour_minutes: 10, arrival_margin_minutes: 8 };
    const blocked = rankCandidates({
      service: SERVICE,
      current: CURRENT,
      currentScore: CURRENT_SCORE,
      scored: [{ cand: tightCand, sc: GOOD_SCORE }],
      threshold: 15,
      config: CONFIG,
    });
    expect(blocked.qualifies).toBe(false);
    expect(blocked.tightArrivalBlocked).toBe(true);
    expect(blocked.ranked).toEqual([]);

    const safeCand = { date: '2026-12-30', start_time: '13:00', technician_id: TECH, detour_minutes: 12, arrival_margin_minutes: 25 };
    const picked = rankCandidates({
      service: SERVICE,
      current: CURRENT,
      currentScore: CURRENT_SCORE,
      scored: [
        { cand: tightCand, sc: GOOD_SCORE },
        { cand: safeCand, sc: GOOD_SCORE },
      ],
      threshold: 15,
      config: CONFIG,
    });
    expect(picked.qualifies).toBe(true);
    expect(picked.tightArrivalBlocked).toBe(false);
    expect(picked.best).toMatchObject({ date: '2026-12-30', arrival_margin_minutes: 25 });

    const forced = rankCandidates({
      service: SERVICE,
      current: { ...CURRENT, conflict: { kind: 'overlap' } },
      currentScore: CURRENT_SCORE,
      scored: [{ cand: tightCand, sc: GOOD_SCORE }],
      threshold: 15,
      config: { ...CONFIG, conflictMaxAddedDriveMinutes: 30 },
    });
    expect(forced.qualifies).toBe(true);
    expect(forced.tightArrivalBlocked).toBe(false);
    expect(forced.best).toMatchObject({ date: '2026-12-29', arrival_margin_minutes: 8 });
    expect(forced.movesWithoutConflict).toBe(false);
    expect(forced.normalBest).toBeUndefined();

    const forcedWithSafe = rankCandidates({
      service: SERVICE,
      current: { ...CURRENT, conflict: { kind: 'overlap' } },
      currentScore: CURRENT_SCORE,
      scored: [
        { cand: tightCand, sc: GOOD_SCORE },
        { cand: safeCand, sc: GOOD_SCORE },
      ],
      threshold: 15,
      config: { ...CONFIG, conflictMaxAddedDriveMinutes: 30 },
    });
    expect(forcedWithSafe.best).toMatchObject({ date: '2026-12-29', arrival_margin_minutes: 8 });
    expect(forcedWithSafe.movesWithoutConflict).toBe(true);
    expect(forcedWithSafe.normalBest).toMatchObject({ date: '2026-12-30', arrival_margin_minutes: 25 });
  });
});

describe('migration 20261129150000_clear_stale_reschedule_escalations', () => {
  test('resets escalated=false only on non-qualifying rows while preserving 3+ auto_dispatch day moves', async () => {
    const raw = jest.fn().mockResolvedValue({ rowCount: 140 });
    const knex = {
      schema: { hasTable: jest.fn().mockResolvedValue(true) },
      raw,
    };

    await migration.up(knex);
    await migration.down(knex);

    expect(knex.schema.hasTable).toHaveBeenCalledWith('reschedule_log');
    expect(raw).toHaveBeenCalledTimes(1);
    const [sql, bindings] = raw.mock.calls[0];
    expect(sql).toContain('UPDATE reschedule_log rl');
    expect(sql).toContain('SET escalated = false');
    expect(sql).toContain("rl.initiated_by = 'auto_dispatch'");
    expect(sql).toContain('rl.original_date IS DISTINCT FROM rl.new_date');
    expect(sql).toContain('rl.original_window IS NOT NULL');
    expect(bindings).toEqual([3]);
  });
});
