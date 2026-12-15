'use strict';

const RouteOptimizer = require('../services/route-optimizer');
const { hasBlockCoords } = require('../services/scheduling/day-blocks');
const { routeCost } = require('../services/auto-dispatch/route-model');
const roadCheck = require('../services/auto-dispatch/road-check');
const { planDay } = require('../services/day-replan/planner');
const dayReplan = require('../services/day-replan/index');
const findTime = require('../services/scheduling/find-time');
const { makeDb, row } = require('./helpers/day-replan-db');

const HQ = RouteOptimizer.HQ;
const ERRAND_PIN = { lat: 27.4702174, lng: -82.5694379 };
const SOUTH_STOP = { lat: 27.381, lng: -82.456 };
const NORTH_STOP = { lat: 27.55, lng: -82.41 };
const FAR_SOUTH = { lat: 27.08, lng: -82.38 };

describe('auto-dispatch routeCost, road-check $0 spend guard, and day-replan integration', () => {
  test('routeCost includes located reminder drive time + 30 min duration, and road-check makes ZERO Google calls for reminder legs', async () => {
    const locatedBlocks = [{
      id: 'rem-errand', startMin: 660, endMin: 690, lat: ERRAND_PIN.lat, lng: ERRAND_PIN.lng,
    }];
    const otherStops = [{
      id: 's1', window_start: '09:00:00', window_end: '10:00:00', estimated_duration_minutes: 30,
      geo: NORTH_STOP, lat: NORTH_STOP.lat, lng: NORTH_STOP.lng, startMin: 540, planning_exempt: true,
    }];
    const candidateVisit = {
      id: 's2', window_start: '12:00:00', window_end: '13:00:00', estimated_duration_minutes: 30,
      geo: SOUTH_STOP, startMin: 720, planning_exempt: true,
    };

    const withoutRem = routeCost(otherStops, candidateVisit, HQ);
    const withRem = routeCost(otherStops, candidateVisit, HQ, { locatedBlocks });
    expect(withRem.driveWithMinutes).toBeGreaterThan(withoutRem.driveWithMinutes);
    expect(withRem.routeTimeWithMinutes).toBeGreaterThan(withoutRem.routeTimeWithMinutes + 29);
    expect(withRem.neighbours.prev.isLocatedBlock).toBe(true);

    // Spend guard: road-check MUST NOT call Google travel.preload when a neighbor is a located block
    const preload = jest.fn();
    const lookup = jest.fn();
    const fakePlace = { [roadCheck.ROAD_LEGS]: roadCheck.roadLegsOf(withRem, '2026-12-18', 720) };
    expect(roadCheck._internals.legsFor(fakePlace)).toBeNull();
    const road = await roadCheck._internals.roadDetour(fakePlace, { preload, lookup });
    expect(road).toBeNull();
    expect(preload).not.toHaveBeenCalled();
    expect(lookup).not.toHaveBeenCalled();
  });

  test('day-replan planner routes around :30 located reminder, handles consecutive reminders, and downgrades infeasible cross-town reminder to plain block', async () => {
    const legMin = (a, b) => RouteOptimizer.fallbackLegMetrics(
      RouteOptimizer.haversine(a.lat, a.lng, b.lat, b.lng),
    ).minutes;

    // 10:45-11:15 off-hour block blocks overlapping 11:00 starts cleanly
    const offHourPlan = planDay({
      stops: [
        { id: 's1', lat: NORTH_STOP.lat, lng: NORTH_STOP.lng, slotStartMin: 540, slotWidthMin: 60, workMin: 40, movable: true, pref: null },
        { id: 's2', lat: SOUTH_STOP.lat, lng: SOUTH_STOP.lng, slotStartMin: 660, slotWidthMin: 60, workMin: 40, movable: true, pref: null },
      ],
      origin: HQ,
      departureMin: 480,
      legMin,
      options: {
        blocks: [{ startMin: 645, endMin: 675, lat: ERRAND_PIN.lat, lng: ERRAND_PIN.lng }],
        firstHour: 8,
        closeMin: 17 * 60,
        minSavingMin: 0,
      },
    });
    expect(offHourPlan.best).not.toBeNull();
    expect(offHourPlan.best.slots.s2).not.toBe(660);

    // Infeasible cross-town reminder fallback in computeTechDay: fixed 10:00 stop far south makes 11:00 north reminder unreachable on drive,
    // so computeTechDay downgrades located reminder to plain time block instead of failing the day.
    const rows = [
      row('s1', 0.01, 10, {
        scheduled_date: '2026-12-18', lat: FAR_SOUTH.lat, lng: FAR_SOUTH.lng,
        raw_lat: FAR_SOUTH.lat, raw_lng: FAR_SOUTH.lng, auto_dispatch_locked: true,
        estimated_duration_minutes: 55, window_start: '10:00:00', window_end: '11:00:00',
      }),
      row('s2', 0.02, 14, {
        scheduled_date: '2026-12-18', lat: NORTH_STOP.lat, lng: NORTH_STOP.lng,
        raw_lat: NORTH_STOP.lat, raw_lng: NORTH_STOP.lng,
        estimated_duration_minutes: 30, window_start: '14:00:00', window_end: '15:00:00',
      }),
      row('s3', 0.03, 15, {
        scheduled_date: '2026-12-18', lat: SOUTH_STOP.lat, lng: SOUTH_STOP.lng,
        raw_lat: SOUTH_STOP.lat, raw_lng: SOUTH_STOP.lng,
        estimated_duration_minutes: 30, window_start: '15:00:00', window_end: '16:00:00',
      }),
    ];
    const db = makeDb({
      rows,
      calendarReminders: [{
        id: 'rem-far', kind: 'drive_by', title: 'North Errand',
        reminder_date: '2026-12-18', reminder_time: '11:00', duration_minutes: 30,
        lat: NORTH_STOP.lat, lng: NORTH_STOP.lng, assigned_to_id: 'tech-1', status: 'active',
      }],
    });
    const env = {
      departureMin: 480, openMin: 480, closeMin: 17 * 60, techBlind: false, maxPerHour: 1,
      techHomes: new Map([['tech-1', HQ]]),
    };
    const dayContext = {
      dateStr: '2026-12-18', now: new Date('2026-12-15T12:00:00Z'), allRows: rows,
      visitCounts: new Map(), customerCounts: new Map(), sent24: new Set(),
      reminder24hOff: new Set(), manualSmsLocked: new Set(),
      told: new Set(), dayTold: new Set(), toldStart: new Map(), toldCap: new Map(),
      personPlaced: new Set(), toldLock: true, unifiedNightLocks: true,
    };
    const plan = await dayReplan._internals.computeTechDay(db.conn, env, {
      dateStr: '2026-12-18', techId: 'tech-1', rows, dayContext,
    });
    expect(plan.skip).toBeUndefined();
    expect(plan.locatedBlockDowngraded).toBe(true);
    expect(plan.blocks.some(hasBlockCoords)).toBe(true);
    expect(plan.effectiveBlocks.some(hasBlockCoords)).toBe(false);
  });

  test('find-time keeps distinct location anchors when a located reminder touches an adjacent service', () => {
    // 09:00-10:00 service at HQ followed immediately by 10:00-10:30 located
    // reminder at FAR_SOUTH (~45 min away). A 45-min 08:00 candidate at HQ
    // must evaluate travel into 09:00 against HQ (0 min drive -> fits),
    // NOT against FAR_SOUTH (~45 min drive -> would fail).
    const tech = { id: 'tech-1', name: 'Tech One', role: 'technician' };
    const services = [{
      id: 'svc-9',
      technician_id: 'tech-1',
      scheduled_date: '2026-12-18',
      window_start: '09:00:00',
      window_end: '10:00:00',
      estimated_duration_minutes: 60,
      status: 'confirmed',
      lat: HQ.lat,
      lng: HQ.lng,
      customer_name: 'Stop A',
      service_type: 'Pest Control',
    }];
    const scheduleBlocks = [{
      id: 'rem-10',
      reminderId: 'rem-10',
      source: 'calendar_reminder',
      technician_id: 'tech-1',
      date: '2026-12-18',
      startMin: 600,
      endMin: 630,
      durationMinutes: 30,
      lat: FAR_SOUTH.lat,
      lng: FAR_SOUTH.lng,
      title: 'Far South Errand',
      kind: 'drive_by',
      status: 'active',
    }];

    const { candidates } = findTime._internals.candidatesForDay('2026-12-18', tech, {
      services,
      geo: {
        newStop: HQ,
        dateFrom: '2026-12-18',
        stopBuffer: 0,
        candidateExpectedMinutes: 45,
        durationMinutes: 45,
        dayOpen: 8 * 60,
        earliestStartMin: 0,
        startFloorByDate: null,
        todayEt: '2026-12-15',
        todayFloorMin: 0,
      },
      excludeSet: new Set(),
      wantsPackedEnds: false,
      wantsExpectedMinutesCredit: false,
      slotStepMinutes: 15,
      durationMinutes: 45,
      dayOpen: 8 * 60,
      dayClose: 17 * 60,
      everyStepStart: true,
      lastEndMin: 17 * 60,
      scheduleBlocks,
    });
    expect(candidates.some((c) => c.start_time === '08:00')).toBe(true);
    // 10:00-10:30 reminder still occupies 10:00 and anchors post-10:30 travel at FAR_SOUTH.
    expect(candidates.some((c) => c.start_time === '10:00')).toBe(false);
    const firstAfterErrand = candidates.find((c) => c.start_time >= '10:30');
    expect(firstAfterErrand).toBeDefined();
    expect(firstAfterErrand.drive_in_minutes).toBeGreaterThan(20);
  });
});
