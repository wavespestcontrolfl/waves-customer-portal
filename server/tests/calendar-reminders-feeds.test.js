'use strict';

const RouteOptimizer = require('../services/route-optimizer');
const { attachPlannedBlocks } = require('../services/scheduling/planned-blocks');
const { attachDriveLegs } = require('../services/scheduling/stop-drive-legs');
const {
  loadScheduleDayReminderInputs,
  applyScheduleDayReminders,
  enrichScheduleDayWithReminders,
  attachWeekRemindersAndBlocks,
} = require('../services/scheduling/schedule-feed-reminders');

const HQ = RouteOptimizer.HQ;
const ERRAND_PIN = { lat: 27.4702174, lng: -82.5694379 };
const NORTH_STOP = { lat: 27.55, lng: -82.41 };
const SOUTH_STOP = { lat: 27.381, lng: -82.456 };

describe('calendar reminders schedule feeds (planned-blocks, stop-drive-legs, schedule-feed-reminders)', () => {
  test('attachPlannedBlocks simulates a day with 0 customer visits and 1 located reminder', () => {
    const locatedBlock = {
      id: 'rem-solo',
      reminderId: 'rem-solo',
      source: 'calendar_reminder',
      title: 'Errand Stop',
      startMin: 660,
      endMin: 690,
      reminderStartMin: 660,
      durationMinutes: 30,
      lat: ERRAND_PIN.lat,
      lng: ERRAND_PIN.lng,
    };
    const plans = attachPlannedBlocks([], {
      departureMin: 480,
      home: HQ,
      blockedIntervals: [locatedBlock],
    });
    expect(plans.get('rem-solo')).toEqual({
      plannedArrivalMin: 660,
      plannedMinutes: 30,
    });
  });

  test('attachDriveLegs weaves a located reminder chronologically, sets drive lines, and returns unified dayDriveMinutes', () => {
    const services = [
      {
        id: 'svc-am',
        customerName: 'Stop A',
        windowStart: '09:00:00',
        windowEnd: '11:00:00',
        estimatedDuration: 60,
        status: 'confirmed',
        lat: NORTH_STOP.lat,
        lng: NORTH_STOP.lng,
      },
      {
        id: 'svc-pm',
        customerName: 'Stop B',
        windowStart: '15:00:00',
        windowEnd: '17:00:00',
        estimatedDuration: 45,
        status: 'confirmed',
        lat: SOUTH_STOP.lat,
        lng: SOUTH_STOP.lng,
      },
    ];
    const reminder = {
      id: 'rem-errand',
      kind: 'drive_by',
      title: 'Errand Stop',
      reminderTime: '11:00',
      durationMinutes: 30,
      lat: ERRAND_PIN.lat,
      lng: ERRAND_PIN.lng,
      status: 'active',
    };

    const summary = attachDriveLegs(services, { now: null, locatedReminders: [reminder] });
    expect(summary.driveLegUnknown).toBe(false);
    expect(reminder.driveInShown).toBe(true);
    expect(reminder.driveFromPrevMin).toBeGreaterThan(0);
    expect(reminder.drivePrevName).toBe('Stop A');
    expect(services[1].driveInShown).toBe(true);
    expect(services[1].driveFromPrevMin).toBeGreaterThan(0);
    expect(services[1].drivePrevName).toBe('Errand Stop');
    expect(summary.dayDriveMinutes).toBe(reminder.driveFromPrevMin + services[1].driveFromPrevMin);
  });

  test('attachDriveLegs places equal-start reminders before equal-start services to match simulateArrivalRoute', () => {
    const services = [
      {
        id: 'svc-9',
        customerName: 'Stop A',
        windowStart: '09:00:00',
        windowEnd: '11:00:00',
        estimatedDuration: 60,
        status: 'confirmed',
        lat: NORTH_STOP.lat,
        lng: NORTH_STOP.lng,
      },
    ];
    const reminder = {
      id: 'rem-9',
      kind: 'drive_by',
      title: 'Morning Errand',
      reminderTime: '09:00',
      durationMinutes: 30,
      lat: ERRAND_PIN.lat,
      lng: ERRAND_PIN.lng,
      status: 'active',
    };
    attachDriveLegs(services, { now: null, locatedReminders: [reminder] });
    expect(reminder.firstStop).toBe(true);
    expect(reminder.driveLateMin).toBeNull();
    expect(services[0].drivePrevName).toBe('Morning Errand');
    expect(services[0].driveLateMin).toBeNull();
  });

  test('attachDriveLegs matches simulateArrivalRoute insertion when tie-proximity places a 09:30 stop before a 09:00 stop', () => {
    const services = [
      {
        id: 'svc-930',
        customerName: 'Stop Nine Thirty',
        windowStart: '09:30:00',
        windowEnd: '11:30:00',
        displayOrder: 0,
        estimatedDuration: 30,
        status: 'confirmed',
        lat: NORTH_STOP.lat,
        lng: NORTH_STOP.lng,
      },
      {
        id: 'svc-900',
        customerName: 'Stop Nine',
        windowStart: '09:00:00',
        windowEnd: '11:00:00',
        displayOrder: 1,
        estimatedDuration: 30,
        status: 'confirmed',
        lat: SOUTH_STOP.lat,
        lng: SOUTH_STOP.lng,
      },
    ];
    const reminder = {
      id: 'rem-915',
      kind: 'drive_by',
      title: 'Errand Nine Fifteen',
      reminderTime: '09:15',
      durationMinutes: 30,
      lat: ERRAND_PIN.lat,
      lng: ERRAND_PIN.lng,
      status: 'active',
    };
    attachDriveLegs(services, { now: null, locatedReminders: [reminder] });
    expect(reminder.firstStop).toBe(true);
    expect(services[0].drivePrevName).toBe('Errand Nine Fifteen');
    expect(services[1].drivePrevName).toBe('Stop Nine Thirty');
  });

  test('attachDriveLegs preserves sorted order of equal-time located reminders and applies unlocated blocks to lateness', () => {
    const services = [
      {
        id: 'svc-am', customerName: 'Stop A', windowStart: '08:00:00', windowEnd: '10:00:00',
        estimatedDuration: 30, status: 'confirmed', lat: HQ.lat, lng: HQ.lng,
      },
      {
        id: 'svc-late', customerName: 'Stop B', windowStart: '10:00:00', windowEnd: '12:00:00',
        estimatedDuration: 30, status: 'confirmed', lat: HQ.lat + 0.01, lng: HQ.lng,
      },
    ];
    const remA = {
      id: 'rem-a', kind: 'drive_by', title: 'Errand A', reminderTime: '11:00',
      durationMinutes: 30, lat: NORTH_STOP.lat, lng: NORTH_STOP.lng, status: 'active',
    };
    const remB = {
      id: 'rem-b', kind: 'drive_by', title: 'Errand B', reminderTime: '11:00',
      durationMinutes: 30, lat: SOUTH_STOP.lat, lng: SOUTH_STOP.lng, status: 'active',
    };
    attachDriveLegs(services, {
      now: null,
      locatedReminders: [remB, remA],
      unlocatedBlocks: [{ startMin: 600, endMin: 780 }], // 10:00-13:00 unlocated block pushes 10:00 Stop B to 13:00 (60m late)
    });
    expect(remA.drivePrevName).toBe('Stop B');
    expect(remB.drivePrevName).toBe('Errand A');
    expect(services[1].driveLateMin).toBeGreaterThanOrEqual(60);
  });

  test('attachPlannedBlocks splits plannedStopKey across an errand and suppresses reminder plans after a missing-pin stop', () => {
    const samePinServices = [
      { id: 's-am', customerName: 'Site AM', windowStart: '08:00:00', windowEnd: '10:00:00', estimatedDuration: 30, status: 'confirmed', lat: NORTH_STOP.lat, lng: NORTH_STOP.lng },
      { id: 's-pm', customerName: 'Site PM', windowStart: '14:00:00', windowEnd: '16:00:00', estimatedDuration: 30, status: 'confirmed', lat: NORTH_STOP.lat, lng: NORTH_STOP.lng },
    ];
    const midErrand = {
      id: 'rem-mid', reminderId: 'rem-mid', source: 'calendar_reminder', title: 'Midday Errand',
      startMin: 660, endMin: 690, reminderStartMin: 660, durationMinutes: 30,
      lat: ERRAND_PIN.lat, lng: ERRAND_PIN.lng,
    };
    attachPlannedBlocks(samePinServices, { departureMin: 480, home: HQ, blockedIntervals: [midErrand] });
    expect(samePinServices[0].plannedStopKey).not.toBe(samePinServices[1].plannedStopKey);

    const brokenServices = [
      { id: 's-ok', customerName: 'Pinned Stop', windowStart: '08:00:00', windowEnd: '10:00:00', estimatedDuration: 30, status: 'confirmed', lat: NORTH_STOP.lat, lng: NORTH_STOP.lng },
      { id: 's-nopin', customerName: 'Unpinned Stop', windowStart: '10:00:00', windowEnd: '12:00:00', estimatedDuration: 30, status: 'confirmed', lat: null, lng: null },
    ];
    const plansAfterBroken = attachPlannedBlocks(brokenServices, { departureMin: 480, home: HQ, blockedIntervals: [midErrand] });
    expect(plansAfterBroken.has('rem-mid')).toBe(false);
  });

  test('attachDriveLegs matches mergeDayBlocks order for unequal-duration equal-start reminders and splits visit-group stops across intervening reminders', () => {
    const services = [
      { id: 'svc-am', customerName: 'Stop A', windowStart: '08:00:00', windowEnd: '10:00:00', estimatedDuration: 30, status: 'confirmed', lat: HQ.lat, lng: HQ.lng },
    ];
    const shortA = { id: 'rem-a', kind: 'drive_by', title: 'Short A', reminderTime: '11:00', durationMinutes: 15, lat: NORTH_STOP.lat, lng: NORTH_STOP.lng, status: 'active' };
    const longB = { id: 'rem-b', kind: 'drive_by', title: 'Long B', reminderTime: '11:00', durationMinutes: 60, lat: SOUTH_STOP.lat, lng: SOUTH_STOP.lng, status: 'active' };
    attachDriveLegs(services, { now: null, locatedReminders: [shortA, longB] });
    expect(longB.drivePrevName).toBe('Stop A');
    expect(shortA.drivePrevName).toBe('Long B');

    const groupedServices = [
      { id: 'vg-1', visitId: 'visit-split', customerName: 'Grouped Site', windowStart: '09:00:00', windowEnd: '10:00:00', estimatedDuration: 30, status: 'confirmed', lat: NORTH_STOP.lat, lng: NORTH_STOP.lng },
      { id: 'vg-2', visitId: 'visit-split', customerName: 'Grouped Site', windowStart: '13:00:00', windowEnd: '14:00:00', estimatedDuration: 30, status: 'confirmed', lat: NORTH_STOP.lat, lng: NORTH_STOP.lng },
    ];
    const midReminder = { id: 'rem-11', kind: 'drive_by', title: 'Midday Errand', reminderTime: '11:00', durationMinutes: 30, lat: ERRAND_PIN.lat, lng: ERRAND_PIN.lng, status: 'active' };
    const summary = attachDriveLegs(groupedServices, { now: null, locatedReminders: [midReminder] });
    expect(midReminder.drivePrevName).toBe('Grouped Site');
    expect(midReminder.driveLateMin).toBeNull();
    expect(groupedServices[1].drivePrevName).toBe('Midday Errand');
    expect(groupedServices[1].driveFromPrevMin).toBe(midReminder.driveFromPrevMin);
    expect(summary.dayDriveMinutes).toBe(midReminder.driveFromPrevMin * 2);

    attachPlannedBlocks(groupedServices, {
      departureMin: 480,
      home: HQ,
      blockedIntervals: [{ id: 'rem-11', reminderId: 'rem-11', source: 'calendar_reminder', startMin: 660, endMin: 690, reminderStartMin: 660, durationMinutes: 30, lat: ERRAND_PIN.lat, lng: ERRAND_PIN.lng }],
    });
    expect(groupedServices[0].plannedStopKey).not.toBe(groupedServices[1].plannedStopKey);
  });

  test('attachDriveLegs preserves outbound and return legs when two same-address visits surround a located reminder', () => {
    const services = [
      {
        id: 'svc-1',
        customerName: 'Same Site AM',
        windowStart: '08:00:00',
        windowEnd: '10:00:00',
        estimatedDuration: 30,
        status: 'confirmed',
        lat: NORTH_STOP.lat,
        lng: NORTH_STOP.lng,
      },
      {
        id: 'svc-2',
        customerName: 'Same Site PM',
        windowStart: '14:00:00',
        windowEnd: '16:00:00',
        estimatedDuration: 30,
        status: 'confirmed',
        lat: NORTH_STOP.lat,
        lng: NORTH_STOP.lng,
      },
    ];
    const reminder = {
      id: 'rem-mid',
      kind: 'drive_by',
      title: 'Midday Errand',
      reminderTime: '11:00',
      durationMinutes: 30,
      lat: ERRAND_PIN.lat,
      lng: ERRAND_PIN.lng,
      status: 'active',
    };
    const summary = attachDriveLegs(services, { now: null, locatedReminders: [reminder] });
    expect(reminder.driveFromPrevMin).toBeGreaterThan(0);
    expect(services[1].driveFromPrevMin).toBe(reminder.driveFromPrevMin);
    expect(services[1].drivePrevName).toBe('Midday Errand');
    expect(summary.dayDriveMinutes).toBe(reminder.driveFromPrevMin * 2);
  });

  test('attachDriveLegs ignores elapsed active reminders in same-day clockRoute lateness check', () => {
    const services = [
      {
        id: 'svc-am',
        customerName: 'Stop A',
        windowStart: '09:00:00',
        windowEnd: '10:00:00',
        estimatedDuration: 45,
        status: 'completed',
        checkOutTime: '2026-12-15T14:45:00Z',
        lat: HQ.lat,
        lng: HQ.lng,
      },
      {
        id: 'svc-pm',
        customerName: 'Stop B',
        windowStart: '13:30:00',
        windowEnd: '15:30:00',
        estimatedDuration: 30,
        status: 'confirmed',
        lat: HQ.lat + 0.01,
        lng: HQ.lng,
      },
    ];
    const elapsedReminder = {
      id: 'rem-elapsed',
      kind: 'drive_by',
      title: 'Morning Errand',
      reminderTime: '10:00',
      durationMinutes: 30,
      lat: ERRAND_PIN.lat,
      lng: ERRAND_PIN.lng,
      status: 'active',
    };
    // 13:00 ET (EST = UTC-5 -> 18:00Z): 10:00-10:30 reminder already elapsed, so 13:30 stop is NOT late.
    attachDriveLegs(services, { now: new Date('2026-12-15T18:00:00Z'), locatedReminders: [elapsedReminder] });
    expect(services[1].driveLateMin).toBeNull();
  });

  test('enrichScheduleDayWithReminders and attachWeekRemindersAndBlocks fail closed when non-admin lacks technicianId', async () => {
    const fakeConn = jest.fn(() => {
      throw new Error('should not query DB without technicianId for non-admin');
    });
    const listRemindersFn = jest.fn();

    const dayResult = await enrichScheduleDayWithReminders({
      conn: fakeConn,
      date: '2026-12-15',
      req: { techRole: undefined, technicianId: null },
      byTech: {},
      legsToday: false,
      departureMin: 480,
      homeFromMap: () => HQ,
      listRemindersFn,
    });
    expect(dayResult).toEqual({ calendarReminders: [], scheduleBlocks: [], dayDriveMinutes: null });
    expect(listRemindersFn).not.toHaveBeenCalled();

    const days = [{ date: '2026-12-15', services: [] }];
    await attachWeekRemindersAndBlocks({
      conn: fakeConn,
      days,
      req: { techRole: 'technician', technicianId: null },
    });
    expect(days[0].calendarReminders).toEqual([]);
    expect(days[0].scheduleBlocks).toEqual([]);
    expect(fakeConn).not.toHaveBeenCalled();
  });

  test('applyScheduleDayReminders after recheck pruning never leaks removed customer names into reminder drivePrevName', async () => {
    const reminder = {
      id: 'rem-1',
      kind: 'drive_by',
      title: 'Errand Stop',
      reminderDate: '2026-12-15',
      reminderTime: '11:00',
      durationMinutes: 30,
      lat: ERRAND_PIN.lat,
      lng: ERRAND_PIN.lng,
      assignedToId: 'tech-1',
      status: 'active',
    };
    const byTech = {
      'tech-1': {
        technicianId: 'tech-1',
        services: [
          {
            id: 'svc-reassigned',
            customerName: 'Removed Stop',
            windowStart: '09:00:00',
            windowEnd: '11:00:00',
            estimatedDuration: 60,
            status: 'confirmed',
            lat: NORTH_STOP.lat,
            lng: NORTH_STOP.lng,
          },
          {
            id: 'svc-kept',
            customerName: 'Authorized Stop',
            windowStart: '15:00:00',
            windowEnd: '17:00:00',
            estimatedDuration: 45,
            status: 'confirmed',
            lat: SOUTH_STOP.lat,
            lng: SOUTH_STOP.lng,
          },
        ],
      },
    };
    const fakeConn = () => {
      const q = {
        whereNot: () => q,
        whereNotNull: () => q,
        where: () => q,
        whereIn: () => q,
        select: async () => [],
      };
      return q;
    };

    const inputs = await loadScheduleDayReminderInputs({
      conn: fakeConn,
      date: '2026-12-15',
      req: { techRole: 'technician', technicianId: 'tech-1' },
      byTech,
      legsToday: false,
      listRemindersFn: async () => [reminder],
    });
    // Simulate applyTechScheduleFeedRecheck pruning the reassigned visit before stamping legs.
    byTech['tech-1'].services = byTech['tech-1'].services.filter((s) => s.id !== 'svc-reassigned');

    const res = applyScheduleDayReminders({
      inputs,
      byTech,
      legsToday: false,
      departureMin: 480,
      homeFromMap: () => HQ,
    });
    expect(res.calendarReminders[0].drivePrevName).toBeNull();
    expect(res.calendarReminders[0].firstStop).toBe(true);
    expect(byTech['tech-1'].services[0].drivePrevName).toBe('Errand Stop');
  });

  test('loadScheduleDayReminderInputs respects GATE_SCHEDULING_CAPACITY for schedule blocks while always loading reminders', async () => {
    const prevCap = process.env.GATE_SCHEDULING_CAPACITY;
    try {
      process.env.GATE_SCHEDULING_CAPACITY = 'off';
      const tablesQueriedForDayBlocks = [];
      const fakeConn = (table) => {
        const q = {
          whereNot: () => q,
          whereNotNull: () => q,
          where: () => q,
          whereIn: () => q,
          select: async (...cols) => {
            if (cols.includes('updated_at')) tablesQueriedForDayBlocks.push(table);
            if (table === 'calendar_reminders') {
              return [{
                id: 'rem-1', kind: 'drive_by', title: 'Errand Stop', reminder_date: '2026-12-15',
                reminder_time: '11:00', duration_minutes: 30, lat: ERRAND_PIN.lat, lng: ERRAND_PIN.lng,
                assigned_to_id: 'tech-1', status: 'active',
              }];
            }
            return [];
          },
        };
        return q;
      };

      const inputs = await loadScheduleDayReminderInputs({
        conn: fakeConn,
        date: '2026-12-15',
        req: { techRole: 'admin', technicianId: 'tech-1' },
        byTech: { 'tech-1': { technicianId: 'tech-1', services: [] } },
        legsToday: false,
        listRemindersFn: async () => [],
      });
      expect(tablesQueriedForDayBlocks).toContain('calendar_reminders');
      expect(tablesQueriedForDayBlocks).not.toContain('tech_schedule_blocks');
      expect(inputs.dayBlocks).toHaveLength(1);
    } finally {
      if (prevCap === undefined) delete process.env.GATE_SCHEDULING_CAPACITY;
      else process.env.GATE_SCHEDULING_CAPACITY = prevCap;
    }
  });

  test('reminder-type schedule blocks appear in scheduleBlocks feed without shifting route ETAs or dayBlocks', async () => {
    const { blockedIntervalsFor } = require('../services/scheduling/arrival-route');
    const { mergeDayBlocks, loadDayBlocks } = require('../services/scheduling/day-blocks');

    const callbackRow = {
      id: 'blk-cb-1',
      date: '2026-12-21',
      technician_id: 'tech-1',
      start_time: '08:00:00',
      end_time: '08:15:00',
      block_type: 'reminder',
      source: 'lead_callback',
      source_id: '55555555-5555-4555-8555-555555555555',
      title: 'Callback: Pat Sample',
      notes: 'Booked lead callback · (941) 555-0100 · Auto-rings at 8:00 AM',
    };
    const hardBlockRow = {
      id: 'blk-hard-1',
      date: '2026-12-21',
      technician_id: 'tech-1',
      start_time: '12:00:00',
      end_time: '12:30:00',
      block_type: 'blocked',
      source: null,
      source_id: null,
      title: 'Lunch Hold',
      notes: null,
    };

    // Even if passed directly in memory, reminder blocks never enter route/capacity intervals.
    expect(mergeDayBlocks([callbackRow])).toEqual([]);
    expect(blockedIntervalsFor([callbackRow], 'tech-1')).toEqual([]);
    expect(blockedIntervalsFor([callbackRow, hardBlockRow], 'tech-1')).toEqual([{ startMin: 720, endMin: 750 }]);

    const whereNotCalls = [];
    const fakeConn = (table) => {
      const q = {
        whereNot: (...args) => { whereNotCalls.push([table, ...args]); return q; },
        whereNotNull: () => q,
        where: () => q,
        whereIn: () => q,
        select: async (...cols) => {
          if (table === 'tech_schedule_blocks') {
            return cols.includes('updated_at') ? [callbackRow] : [callbackRow];
          }
          return [];
        },
      };
      return q;
    };

    const dayBlocks = await loadDayBlocks(fakeConn, {
      date: '2026-12-21',
      technicianId: 'tech-1',
      includeScheduleBlocks: true,
      includeReminders: false,
    });
    expect(dayBlocks).toEqual([]);
    expect(whereNotCalls).toEqual(expect.arrayContaining([
      ['tech_schedule_blocks', 'block_type', 'available'],
      ['tech_schedule_blocks', 'block_type', 'reminder'],
    ]));

    const makeVisits = () => ({
      'tech-1': {
        technicianId: 'tech-1',
        services: [{
          id: 'svc-8am',
          customerName: 'Morning Stop',
          windowStart: '08:00',
          windowEnd: '09:00',
          estimatedDuration: 45,
          status: 'confirmed',
          lat: SOUTH_STOP.lat,
          lng: SOUTH_STOP.lng,
        }],
      },
    });
    const prevCap = process.env.GATE_SCHEDULING_CAPACITY;
    try {
      process.env.GATE_SCHEDULING_CAPACITY = 'on';
      const byTechWithCb = makeVisits();
      const byTechPlain = makeVisits();
      const inputsWithCb = await loadScheduleDayReminderInputs({
        conn: fakeConn,
        date: '2026-12-21',
        req: { techRole: 'admin', technicianId: 'tech-1' },
        byTech: byTechWithCb,
        legsToday: false,
        listRemindersFn: async () => [],
      });
      const resWithCb = applyScheduleDayReminders({
        inputs: inputsWithCb,
        byTech: byTechWithCb,
        legsToday: false,
        departureMin: 480,
        homeFromMap: () => HQ,
      });
      const resPlain = applyScheduleDayReminders({
        inputs: { calendarReminders: [], scheduleBlocks: [], dayBlocks: [], startPoints: new Map() },
        byTech: byTechPlain,
        legsToday: false,
        departureMin: 480,
        homeFromMap: () => HQ,
      });

      expect(resWithCb.scheduleBlocks).toEqual([{
        id: 'blk-cb-1',
        technicianId: 'tech-1',
        date: '2026-12-21',
        startTime: '08:00',
        endTime: '08:15',
        blockType: 'reminder',
        source: 'lead_callback',
        sourceId: '55555555-5555-4555-8555-555555555555',
        title: 'Callback: Pat Sample',
        notes: 'Booked lead callback · (941) 555-0100 · Auto-rings at 8:00 AM',
      }]);
      expect(byTechWithCb['tech-1'].services[0].plannedArrivalMin)
        .toBe(byTechPlain['tech-1'].services[0].plannedArrivalMin);
      expect(resWithCb.dayDriveMinutes).toBe(resPlain.dayDriveMinutes);
    } finally {
      if (prevCap === undefined) delete process.env.GATE_SCHEDULING_CAPACITY;
      else process.env.GATE_SCHEDULING_CAPACITY = prevCap;
    }
  });
});
