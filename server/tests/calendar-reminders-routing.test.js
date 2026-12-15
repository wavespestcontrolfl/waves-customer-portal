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
  test('merges overlapping schedule_block + located calendar_reminder without double-counting minutes and preserves surrounding unavailable time', () => {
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

    expect(merged).toHaveLength(2);
    expect(merged[0]).toMatchObject({ startMin: 660, endMin: 690, durationMinutes: 30, lat: TAX_COLLECTOR.lat, lng: TAX_COLLECTOR.lng });
    expect(merged[1]).toMatchObject({ startMin: 690, endMin: 720, durationMinutes: 30 });
    expect(hasBlockCoords(merged[1])).toBe(false);
    const totalMinutes = merged.reduce((sum, b) => sum + (b.endMin - b.startMin), 0);
    expect(totalMinutes).toBe(60);

    // Wide unlocated block starting BEFORE the located reminder preserves the preceding
    // unavailable interval so customer stops cannot sneak into 10:00-11:00.
    const wideMerged = mergeDayBlocks([
      {
        id: 'blk-wide', source: 'schedule_block', technician_id: 't1', date: '2026-12-15',
        start_time: '10:00:00', end_time: '12:00:00', startMin: 600, endMin: 720,
      },
      {
        id: 'rem-mid', reminderId: 'rem-mid', source: 'calendar_reminder', technician_id: 't1',
        date: '2026-12-15', start_time: '11:00:00', end_time: '11:30:00', startMin: 660, endMin: 690,
        durationMinutes: 30, lat: TAX_COLLECTOR.lat, lng: TAX_COLLECTOR.lng,
        title: 'Midday Errand', kind: 'drive_by', status: 'active',
      },
    ]);
    expect(wideMerged.map((b) => [b.startMin, b.endMin, hasBlockCoords(b)])).toEqual([
      [600, 660, false],
      [660, 690, true],
      [690, 720, false],
    ]);

    // A 10:30-10:45 customer stop MUST be rejected (tight window) and even a 2-hr window
    // cannot sneak into 10:00-11:00 (must be pushed past 12:00).
    const earlyStop = {
      id: 's-early', window_start: '10:30:00', window_end: '10:45:00',
      estimated_duration_minutes: 15, lat: SOUTH_STOP.lat, lng: SOUTH_STOP.lng, planning_exempt: true,
    };
    const blockedCustomer = simulateArrivalRoute(RouteOptimizer, () => ({ startMin: 630, endMin: 645 }), [earlyStop], {
      startMin: 480,
      origin: HQ,
      end: HQ,
      blockedIntervals: wideMerged.map(toSimBlock),
    });
    expect(blockedCustomer).toBeNull();
    const pushedCustomer = simulateArrivalRoute(RouteOptimizer, effectiveWindowRange, [earlyStop], {
      startMin: 480,
      origin: HQ,
      end: HQ,
      blockedIntervals: wideMerged.map(toSimBlock),
    });
    expect(pushedCustomer).not.toBeNull();
    expect(pushedCustomer.arrivals[0].arrivalMin).toBeGreaterThanOrEqual(720);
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

  test('excludes elapsed located reminders and demotes already-started reminders during remaining-day simulation', () => {
    const morningReminder = {
      id: 'rem-am', reminderId: 'rem-am', source: 'calendar_reminder', title: 'Morning Errand',
      startMin: 600, endMin: 630, reminderStartMin: 600, durationMinutes: 30,
      lat: TAX_COLLECTOR.lat, lng: TAX_COLLECTOR.lng,
    };
    const afternoonStop = {
      id: 's-pm', window_start: '14:00:00', window_end: '15:00:00',
      estimated_duration_minutes: 30, lat: SOUTH_STOP.lat, lng: SOUTH_STOP.lng, planning_exempt: true,
    };

    // Same-day 13:00 lookup with an un-dismissed 10:00-10:30 reminder MUST succeed (not revisit 10:00).
    const pmSim = simulateArrivalRoute(RouteOptimizer, effectiveWindowRange, [afternoonStop], {
      startMin: 780,
      origin: HQ,
      end: HQ,
      blockedIntervals: [morningReminder],
    });
    expect(pmSim).not.toBeNull();
    expect(pmSim.locatedBlockArrivals).toBeUndefined();
    expect(pmSim.arrivals).toHaveLength(1);

    // Same-day 10:15 lookup (reminder already started at 10:00, ends 10:30):
    // afternoon stop still succeeds, while a 10:15-10:25 stop stays blocked.
    const midPmSim = simulateArrivalRoute(RouteOptimizer, effectiveWindowRange, [afternoonStop], {
      startMin: 615,
      origin: HQ,
      end: HQ,
      blockedIntervals: [morningReminder],
    });
    expect(midPmSim).not.toBeNull();

    const midBlockedSim = simulateArrivalRoute(RouteOptimizer, () => ({ startMin: 615, endMin: 625 }), [
      { id: 's-mid', window_start: '10:15:00', window_end: '10:25:00', estimated_duration_minutes: 10, lat: HQ.lat, lng: HQ.lng, planning_exempt: true },
    ], {
      startMin: 615,
      origin: HQ,
      end: HQ,
      blockedIntervals: [morningReminder],
    });
    expect(midBlockedSim).toBeNull();
  });

  test('visits consecutive located reminders before a flexible customer stop when customer-first would miss the second reminder deadline', () => {
    // Customer at 10:00-12:00 (60m work) at HQ finishes at 11:00; driving 10m to rem1
    // (11:00-11:15) lands within grace at 11:10 -> finishes 11:25 -> driving 9m to rem2
    // (11:15-11:30) arrives 11:34 > 11:25 grace! Visiting rem1 then rem2 first lets
    // rem2 finish at 11:39 and the customer start at 11:50 (<= 12:00).
    const rem1 = {
      id: 'rem-1', reminderId: 'rem-1', source: 'calendar_reminder', title: 'First Errand',
      startMin: 660, endMin: 675, reminderStartMin: 660, durationMinutes: 15,
      lat: HQ.lat + 0.015, lng: HQ.lng,
    };
    const rem2 = {
      id: 'rem-2', reminderId: 'rem-2', source: 'calendar_reminder', title: 'Second Errand',
      startMin: 675, endMin: 690, reminderStartMin: 675, durationMinutes: 15,
      lat: HQ.lat + 0.02, lng: HQ.lng,
    };
    const customer = {
      id: 's-flex', window_start: '10:00:00', window_end: '12:00:00',
      estimated_duration_minutes: 60, lat: HQ.lat, lng: HQ.lng, planning_exempt: true,
    };
    const sim = simulateArrivalRoute(RouteOptimizer, effectiveWindowRange, [customer], {
      startMin: 480,
      origin: HQ,
      end: HQ,
      blockedIntervals: [rem1, rem2],
    });
    expect(sim).not.toBeNull();
    expect(sim.locatedBlockArrivals).toHaveLength(2);
    expect(sim.arrivals[0].arrivalMin).toBeGreaterThanOrEqual(690);
    expect(sim.arrivals[0].arrivalMin).toBeLessThanOrEqual(720);
  });
});
