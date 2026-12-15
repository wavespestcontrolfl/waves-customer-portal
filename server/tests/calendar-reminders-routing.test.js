'use strict';

const RouteOptimizer = require('../services/route-optimizer');
const { simulateArrivalRoute, effectiveWindowRange } = require('../services/route-reorder-window-fit');
const { blockedIntervalsFor } = require('../services/scheduling/arrival-route');
const {
  mergeDayBlocks,
  loadDayBlocks,
  blocksForTechDate,
  toSimBlock,
  hasBlockCoords,
  blocksFingerprint,
} = require('../services/scheduling/day-blocks');

const HQ = RouteOptimizer.HQ;
const TAX_COLLECTOR = { lat: 27.4702174, lng: -82.5694379 };
const SOUTH_STOP = { lat: 27.381, lng: -82.456 };
const NORTH_STOP = { lat: 27.55, lng: -82.41 };
const FAR_SOUTH = { lat: 27.08, lng: -82.38 };

describe('day-blocks merging, scoping, and fixtures', () => {
  test('merges overlapping schedule_block + located calendar_reminder without double-counting minutes', () => {
    const merged = mergeDayBlocks([
      {
        id: 'blk-1', source: 'schedule_block', technician_id: 't1', date: '2026-12-15',
        start_time: '11:00:00', end_time: '12:00:00', startMin: 660, endMin: 720,
      },
      {
        id: 'rem-1', reminderId: 'rem-1', source: 'calendar_reminder', technician_id: 't1',
        date: '2026-12-15', start_time: '11:00:00', end_time: '11:30:00', startMin: 660, endMin: 690,
        durationMinutes: 30, lat: TAX_COLLECTOR.lat, lng: TAX_COLLECTOR.lng,
        title: 'Manatee Tax Collector', kind: 'drive_by', status: 'active',
      },
    ]);

    expect(merged).toHaveLength(1);
    expect(merged[0].startMin).toBe(660);
    expect(merged[0].endMin).toBe(720);
    expect(merged[0].endMin - merged[0].startMin).toBe(60);
    expect(merged[0].durationMinutes).toBe(30);
    expect(merged[0].lat).toBe(TAX_COLLECTOR.lat);
    expect(merged[0].lng).toBe(TAX_COLLECTOR.lng);
  });

  test('scopes tech reminders strictly and ignores unassigned reminders', async () => {
    const fakeConn = (table) => {
      const q = {
        whereNot: () => q,
        whereNotNull: () => q,
        where: () => q,
        whereIn: () => q,
        select: async () => (table === 'calendar_reminders' ? [
          {
            id: 'rem-t1', kind: 'drive_by', title: 'Adam Errand', reminder_date: '2026-12-15',
            reminder_time: '11:00', duration_minutes: 30, lat: TAX_COLLECTOR.lat, lng: TAX_COLLECTOR.lng,
            assigned_to_id: 't1', status: 'active',
          },
          {
            id: 'rem-unassigned', kind: 'reminder', title: 'Unassigned', reminder_date: '2026-12-15',
            reminder_time: '12:00', duration_minutes: 30, lat: null, lng: null,
            assigned_to_id: null, status: 'active',
          },
        ] : []),
      };
      return q;
    };

    const all = await loadDayBlocks(fakeConn, { date: '2026-12-15' });
    expect(all.map((b) => b.id)).toEqual(['rem-t1']);
    expect(blocksForTechDate(all, 't1', '2026-12-15')).toHaveLength(1);
    expect(blocksForTechDate(all, 't2', '2026-12-15')).toHaveLength(0);
    expect(hasBlockCoords(toSimBlock(all[0]))).toBe(true);
  });

  test('blocksFingerprint changes when located reminder coordinates change', () => {
    const a = blocksFingerprint([{ startMin: 660, endMin: 690, lat: 27.47, lng: -82.57 }]);
    const b = blocksFingerprint([{ startMin: 660, endMin: 690, lat: 27.38, lng: -82.45 }]);
    expect(a).not.toBe(b);
  });
});

describe('simulateArrivalRoute, planned-blocks, and stop-drive-legs with located reminders', () => {
  test('routes van through located reminder pin, enforces 10-min arrival grace, and NEVER calls paid legMinutes on reminder legs', () => {
    const paidCalls = [];
    const legMinutes = jest.fn((a, b) => {
      paidCalls.push({ a, b });
      return RouteOptimizer.fallbackLegMetrics(RouteOptimizer.haversine(a.lat, a.lng, b.lat, b.lng)).minutes;
    });

    const stops = [
      { id: 's1', window_start: '09:00:00', window_end: '10:00:00', estimated_duration_minutes: 30, lat: NORTH_STOP.lat, lng: NORTH_STOP.lng, planning_exempt: true },
      { id: 's2', window_start: '12:00:00', window_end: '14:00:00', estimated_duration_minutes: 30, lat: SOUTH_STOP.lat, lng: SOUTH_STOP.lng, planning_exempt: true },
    ];
    const locatedBlock = {
      id: 'rem-tax', reminderId: 'rem-tax', source: 'calendar_reminder', title: 'Manatee Tax Collector',
      startMin: 660, endMin: 690, durationMinutes: 30, lat: TAX_COLLECTOR.lat, lng: TAX_COLLECTOR.lng,
    };

    const sim = simulateArrivalRoute(RouteOptimizer, effectiveWindowRange, stops, {
      startMin: 480,
      origin: HQ,
      end: HQ,
      legMinutes,
      blockedIntervals: [locatedBlock],
    });
    expect(sim).not.toBeNull();
    expect(sim.locatedBlockArrivals).toHaveLength(1);
    expect(sim.locatedBlockArrivals[0].arrivalMin).toBe(660);
    expect(sim.locatedBlockArrivals[0].departureMin).toBe(690);
    expect(sim.locatedBlockArrivals[0].driveMin).toBeGreaterThan(0);
    // Spend guard: zero paid legMinutes calls into OR out of the located block
    expect(paidCalls.some((c) => c.a?.isLocatedBlock || c.b?.isLocatedBlock)).toBe(false);

    // Tight 10-min grace: 10:30 stop lasting 50 min far away misses 11:10 grace -> infeasible (null)
    const infeasible = simulateArrivalRoute(RouteOptimizer, effectiveWindowRange, [
      { id: 's-late', window_start: '10:30:00', window_end: '11:30:00', estimated_duration_minutes: 50, lat: FAR_SOUTH.lat, lng: FAR_SOUTH.lng, planning_exempt: true },
    ], {
      startMin: 480,
      origin: HQ,
      end: HQ,
      blockedIntervals: [locatedBlock],
    });
    expect(infeasible).toBeNull();
  });

  test('display mode (reportLate: true) keeps chronological order when morning stops run tight before an 11:00 located reminder', () => {
    const stops = [
      { id: 's1', window_start: '08:00:00', window_end: '10:00:00', estimated_duration_minutes: 60, lat: NORTH_STOP.lat, lng: NORTH_STOP.lng, planning_exempt: true },
      { id: 's2', window_start: '09:00:00', window_end: '11:00:00', estimated_duration_minutes: 60, lat: SOUTH_STOP.lat, lng: SOUTH_STOP.lng, planning_exempt: true },
      { id: 's3', window_start: '09:00:00', window_end: '11:00:00', estimated_duration_minutes: 60, lat: FAR_SOUTH.lat, lng: FAR_SOUTH.lng, planning_exempt: true },
      { id: 's4', window_start: '15:00:00', window_end: '17:00:00', estimated_duration_minutes: 45, lat: SOUTH_STOP.lat, lng: SOUTH_STOP.lng, planning_exempt: true },
    ];
    const locatedBlock = {
      id: 'rem-tax', reminderId: 'rem-tax', source: 'calendar_reminder', title: 'Manatee Tax Collector',
      startMin: 660, endMin: 690, reminderStartMin: 660, durationMinutes: 30,
      lat: TAX_COLLECTOR.lat, lng: TAX_COLLECTOR.lng,
    };
    const sim = simulateArrivalRoute(RouteOptimizer, effectiveWindowRange, stops, {
      startMin: 480,
      origin: HQ,
      end: HQ,
      reportLate: true,
      blockedIntervals: blockedIntervalsFor([locatedBlock]),
    });
    expect(sim).not.toBeNull();
    expect(sim.locatedBlockArrivals).toHaveLength(1);
    const byId = new Map(sim.arrivals.map((a) => [a.id, a]));
    // 11:00 reminder runs AFTER the 09:00 morning stops and BEFORE the 15:00 afternoon stop
    expect(sim.locatedBlockArrivals[0].arrivalMin).toBeGreaterThan(byId.get('s3').arrivalMin);
    expect(byId.get('s4').arrivalMin).toBeGreaterThan(sim.locatedBlockArrivals[0].departureMin);
  });
});
