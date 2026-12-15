'use strict';

const RouteOptimizer = require('../services/route-optimizer');
const { attachPlannedBlocks } = require('../services/scheduling/planned-blocks');
const { attachDriveLegs } = require('../services/scheduling/stop-drive-legs');
const {
  enrichScheduleDayWithReminders,
  attachWeekRemindersAndBlocks,
} = require('../services/scheduling/schedule-feed-reminders');

const HQ = RouteOptimizer.HQ;
const TAX_COLLECTOR = { lat: 27.4702174, lng: -82.5694379 };
const NORTH_STOP = { lat: 27.55, lng: -82.41 };
const SOUTH_STOP = { lat: 27.381, lng: -82.456 };

describe('calendar reminders schedule feeds (planned-blocks, stop-drive-legs, schedule-feed-reminders)', () => {
  test('attachPlannedBlocks simulates a day with 0 customer visits and 1 located reminder', () => {
    const locatedBlock = {
      id: 'rem-solo',
      reminderId: 'rem-solo',
      source: 'calendar_reminder',
      title: 'Manatee Tax Collector',
      startMin: 660,
      endMin: 690,
      reminderStartMin: 660,
      durationMinutes: 30,
      lat: TAX_COLLECTOR.lat,
      lng: TAX_COLLECTOR.lng,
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
        customerName: 'Karen Rossi',
        windowStart: '09:00:00',
        windowEnd: '11:00:00',
        estimatedDuration: 60,
        status: 'confirmed',
        lat: NORTH_STOP.lat,
        lng: NORTH_STOP.lng,
      },
      {
        id: 'svc-pm',
        customerName: 'Anthony Mantha',
        windowStart: '15:00:00',
        windowEnd: '17:00:00',
        estimatedDuration: 45,
        status: 'confirmed',
        lat: SOUTH_STOP.lat,
        lng: SOUTH_STOP.lng,
      },
    ];
    const reminder = {
      id: 'rem-tax',
      kind: 'drive_by',
      title: 'Manatee Tax Collector',
      reminderTime: '11:00',
      durationMinutes: 30,
      lat: TAX_COLLECTOR.lat,
      lng: TAX_COLLECTOR.lng,
      status: 'active',
    };

    const summary = attachDriveLegs(services, { now: null, locatedReminders: [reminder] });
    expect(summary.driveLegUnknown).toBe(false);
    expect(reminder.driveInShown).toBe(true);
    expect(reminder.driveFromPrevMin).toBeGreaterThan(0);
    expect(reminder.drivePrevName).toBe('Karen Rossi');
    expect(services[1].driveInShown).toBe(true);
    expect(services[1].driveFromPrevMin).toBeGreaterThan(0);
    expect(services[1].drivePrevName).toBe('Manatee Tax Collector');
    expect(summary.dayDriveMinutes).toBe(reminder.driveFromPrevMin + services[1].driveFromPrevMin);
  });

  test('attachDriveLegs ignores elapsed active reminders in same-day clockRoute lateness check', () => {
    const services = [
      {
        id: 'svc-am',
        customerName: 'Morning Stop',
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
        customerName: 'Afternoon Stop',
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
      title: '10 AM Errand',
      reminderTime: '10:00',
      durationMinutes: 30,
      lat: TAX_COLLECTOR.lat,
      lng: TAX_COLLECTOR.lng,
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

  test('enrichScheduleDayWithReminders attaches planned arrivals, drive legs, and dayDriveMinutes for admin view', async () => {
    const reminder = {
      id: 'rem-1',
      kind: 'drive_by',
      title: 'Manatee Tax Collector',
      reminderDate: '2026-12-15',
      reminderTime: '11:00',
      durationMinutes: 30,
      lat: TAX_COLLECTOR.lat,
      lng: TAX_COLLECTOR.lng,
      assignedToId: 'tech-1',
      status: 'active',
    };
    const services = [
      {
        id: 's1',
        customerName: 'Karen Rossi',
        windowStart: '09:00:00',
        windowEnd: '11:00:00',
        estimatedDuration: 60,
        status: 'confirmed',
        lat: NORTH_STOP.lat,
        lng: NORTH_STOP.lng,
      },
      {
        id: 's2',
        customerName: 'Anthony Mantha',
        windowStart: '15:00:00',
        windowEnd: '17:00:00',
        estimatedDuration: 45,
        status: 'confirmed',
        lat: SOUTH_STOP.lat,
        lng: SOUTH_STOP.lng,
      },
    ];
    const fakeConn = (table) => {
      const q = {
        whereNot: () => q,
        whereNotNull: () => q,
        where: () => q,
        whereIn: () => q,
        select: async () => (table === 'tech_schedule_blocks'
          ? [{ id: 'blk-1', date: '2026-12-15', technician_id: 'tech-1', start_time: '11:00:00', end_time: '12:00:00', title: 'Tax Collector' }]
          : (table === 'calendar_reminders'
            ? [{
              id: 'rem-1', kind: 'drive_by', title: 'Manatee Tax Collector', reminder_date: '2026-12-15',
              reminder_time: '11:00', duration_minutes: 30, lat: TAX_COLLECTOR.lat, lng: TAX_COLLECTOR.lng,
              assigned_to_id: 'tech-1', status: 'active',
            }]
            : [])),
      };
      return q;
    };

    const res = await enrichScheduleDayWithReminders({
      conn: fakeConn,
      date: '2026-12-15',
      req: { techRole: 'admin', technicianId: 'tech-1' },
      byTech: { 'tech-1': { technicianId: 'tech-1', services } },
      legsToday: false,
      departureMin: 480,
      homeFromMap: () => HQ,
      listRemindersFn: async () => [reminder],
    });

    expect(res.scheduleBlocks).toHaveLength(1);
    expect(res.calendarReminders).toHaveLength(1);
    expect(res.calendarReminders[0].plannedArrivalMin).toBeGreaterThanOrEqual(660);
    expect(res.calendarReminders[0].driveInShown).toBe(true);
    expect(res.calendarReminders[0].drivePrevName).toBe('Karen Rossi');
    expect(services[1].drivePrevName).toBe('Manatee Tax Collector');
    expect(res.dayDriveMinutes).toBe(res.calendarReminders[0].driveFromPrevMin + services[1].driveFromPrevMin);
  });
});
