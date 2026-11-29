const {
  RAMP_EXTRA_MIN,
  RAMP_EXTRA_MAX,
  RAMP_ERROR,
  normalizeRampMinutes,
  validateRampMinutesInput,
  rampFromMap,
  loadTechRampMinutes,
  loadTechRampMap,
} = require('../services/scheduling/tech-ramp');
const { workDuration, startCoVisitChain, advanceCoVisit } = require('../services/route-reorder-window-fit');
const { routeCost } = require('../services/auto-dispatch/route-model');

describe('tech-ramp helpers', () => {
  test('normalizeRampMinutes clamps out-of-range and non-integer inputs safely to 0', () => {
    expect(RAMP_EXTRA_MIN).toBe(0);
    expect(RAMP_EXTRA_MAX).toBe(60);
    expect(normalizeRampMinutes(undefined)).toBe(0);
    expect(normalizeRampMinutes(null)).toBe(0);
    expect(normalizeRampMinutes('')).toBe(0);
    expect(normalizeRampMinutes('15')).toBe(15);
    expect(normalizeRampMinutes(0)).toBe(0);
    expect(normalizeRampMinutes(60)).toBe(60);
    expect(normalizeRampMinutes(-5)).toBe(0);
    expect(normalizeRampMinutes(61)).toBe(0);
    expect(normalizeRampMinutes(12.5)).toBe(0);
    expect(normalizeRampMinutes('abc')).toBe(0);
  });

  test('validateRampMinutesInput validates 0..60 integers and accepts clear/undefined', () => {
    expect(validateRampMinutesInput(undefined)).toEqual({ patch: {} });
    expect(validateRampMinutesInput(null)).toEqual({ patch: { ramp_extra_minutes: 0 } });
    expect(validateRampMinutesInput('')).toEqual({ patch: { ramp_extra_minutes: 0 } });
    expect(validateRampMinutesInput(0)).toEqual({ patch: { ramp_extra_minutes: 0 } });
    expect(validateRampMinutesInput(20)).toEqual({ patch: { ramp_extra_minutes: 20 } });
    expect(validateRampMinutesInput(60)).toEqual({ patch: { ramp_extra_minutes: 60 } });
    expect(validateRampMinutesInput(-1)).toEqual({ error: RAMP_ERROR });
    expect(validateRampMinutesInput(61)).toEqual({ error: RAMP_ERROR });
    expect(validateRampMinutesInput(12.5)).toEqual({ error: RAMP_ERROR });
    expect(validateRampMinutesInput('15')).toEqual({ error: RAMP_ERROR });
  });

  test('loadTechRampMinutes and loadTechRampMap safely degrade on minimal mock conns and normalize DB rows', async () => {
    expect(await loadTechRampMinutes(null, 'tech-1')).toBe(0);
    expect(await loadTechRampMinutes(() => ({}), 'tech-1')).toBe(0);
    const mockDb = (table) => {
      if (table !== 'technicians') return {};
      return {
        where: () => ({ first: async () => ({ ramp_extra_minutes: 25 }) }),
        whereIn: () => ({ select: async () => [{ id: 'TECH-A', ramp_extra_minutes: 20 }, { id: 'TECH-B', ramp_extra_minutes: 0 }] }),
        select: async () => [],
      };
    };
    expect(await loadTechRampMinutes(mockDb, 'tech-a')).toBe(25);
    const map = await loadTechRampMap(mockDb, ['TECH-A', 'TECH-B']);
    expect(rampFromMap(map, 'tech-a')).toBe(20);
    expect(rampFromMap(map, 'tech-b')).toBe(0);
  });
});

describe('workDuration & routeCost with ramp_extra_minutes', () => {
  test('workDuration adds ramp_extra_minutes on top of planned/window/estimate durations without erasing planning minutes', () => {
    const baseStop = { window_start: '09:00:00', window_end: '10:00:00', estimated_duration_minutes: 30 };
    expect(workDuration(baseStop)).toBe(60);
    expect(workDuration({ ...baseStop, ramp_extra_minutes: 20 })).toBe(80);
    const plannedStop = {
      service_type: 'Pest Control',
      is_recurring: true,
      preserveCapacity: true,
      window_start: '09:00:00',
      window_end: '10:00:00',
      estimated_duration_minutes: 60,
    };
    const basePlanned = workDuration(plannedStop);
    expect(workDuration({ ...plannedStop, ramp_extra_minutes: 15 })).toBe(basePlanned + 15);
  });

  test('co-visit chain charges ramp once per physical stop instead of multiplying across members', () => {
    const a = { estimated_duration_minutes: 25, ramp_extra_minutes: 15 };
    const b = { estimated_duration_minutes: 20, ramp_extra_minutes: 15 };
    const start = startCoVisitChain(a);
    expect(start.coMerged).toBe(40);
    const next = advanceCoVisit({ clock: 540 + start.coMerged, ...start }, b);
    expect(next.coMerged).toBe(60); // 25 + 20 + 15 once (not + 30)
  });

  test('routeCost charges rampExtraMinutes once per physical existing stop and once for the moving visit', () => {
    const p1 = { lat: 27.4, lng: -82.5 };
    const p2 = { lat: 27.45, lng: -82.52 };
    const p3 = { lat: 27.5, lng: -82.54 };
    const existing = [
      { id: 's1', startMin: 540, estimated_duration_minutes: 30, geo: p1 },
      { id: 's2', startMin: 600, estimated_duration_minutes: 30, geo: p2, visit_id: 'v-shared' },
      { id: 's3', startMin: 600, estimated_duration_minutes: 20, geo: p2, visit_id: 'v-shared' },
    ];
    const mover = { id: 'm1', startMin: 660, estimated_duration_minutes: 30, geo: p3 };
    const base = routeCost(existing, mover);
    const ramped = routeCost(existing, mover, undefined, { rampExtraMinutes: 15 });
    expect(ramped.detourMinutes).toBe(base.detourMinutes);
    expect(ramped.routeTimeWithoutMinutes).toBe(base.routeTimeWithoutMinutes + 2 * 15);
    expect(ramped.routeTimeWithMinutes).toBe(base.routeTimeWithMinutes + 3 * 15);
  });
});
