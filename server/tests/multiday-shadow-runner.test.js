'use strict';

const featureGates = require('../config/feature-gates');
const { runMultidayShadowIfEnabled, loadShadowSnapshot, checkPlanHours, savedAtHours } = require('../services/auto-dispatch/multiday-shadow-runner');

describe('Multi-Day Group Solver Shadow Runner (Phase 2a-2)', () => {
  test('gate parser defaults to off, rejects non-shadow truthy values, and skips all DB reads when off', async () => {
    const prev = process.env.GATE_AUTO_DISPATCH_MULTIDAY_SOLVER;
    try {
      delete process.env.GATE_AUTO_DISPATCH_MULTIDAY_SOLVER;
      expect(featureGates.autoDispatchMultidaySolverMode()).toBe('off');
      process.env.GATE_AUTO_DISPATCH_MULTIDAY_SOLVER = 'true';
      expect(featureGates.autoDispatchMultidaySolverMode()).toBe('off');
      process.env.GATE_AUTO_DISPATCH_MULTIDAY_SOLVER = 'shadow';
      expect(featureGates.autoDispatchMultidaySolverMode()).toBe('shadow');

      delete process.env.GATE_AUTO_DISPATCH_MULTIDAY_SOLVER;
      const throwingConn = jest.fn(() => { throw new Error('must not query DB when gate is off'); });
      const res = await runMultidayShadowIfEnabled({ conn: throwingConn, now: new Date('2026-12-18T09:40:00Z') });
      expect(res).toEqual({ status: 'off' });
      expect(throwingConn).not.toHaveBeenCalled();
    } finally {
      if (prev === undefined) delete process.env.GATE_AUTO_DISPATCH_MULTIDAY_SOLVER;
      else process.env.GATE_AUTO_DISPATCH_MULTIDAY_SOLVER = prev;
    }
  });

  test('shadow mode fails closed (degraded=true, 0 moves) when blackout/calendar guards cannot be read', async () => {
    const prev = process.env.GATE_AUTO_DISPATCH_MULTIDAY_SOLVER;
    try {
      process.env.GATE_AUTO_DISPATCH_MULTIDAY_SOLVER = 'shadow';
      const mockConn = (table) => {
        if (table === 'schedule_blackout_dates' || table === 'system_settings') {
          throw new Error('simulated DB read outage');
        }
        const rows = table === 'technicians'
          ? [{ id: 'tech-1', name: 'Adam', shift_start: '08:00', shift_end: '17:00', work_days: [3, 4, 5, 6, 0] }]
          : table === 'scheduled_services'
            ? [
              { id: 's-1', scheduled_date: '2026-12-24', window_start: '09:00', window_end: '11:00', technician_id: 'tech-1', customer_id: 'c-1', lat: 27.588, lng: -82.426, service_type: 'Pest Control', is_recurring: true },
              { id: 's-2', scheduled_date: '2026-12-24', window_start: '11:00', window_end: '13:00', technician_id: null, customer_id: 'c-2', lat: null, lng: null, service_type: 'Pest Control', is_recurring: true },
            ]
            : [];
        const chain = {
          leftJoin: () => chain, where: () => chain, whereNull: () => chain, whereNotNull: () => chain,
          whereIn: () => chain, whereBetween: () => chain, whereRaw: () => chain,
          select: () => (table === 'technicians' ? Promise.resolve(rows) : chain),
          limit: () => Promise.resolve(rows),
          first: () => Promise.resolve(null),
          then: (res, rej) => Promise.resolve(rows).then(res, rej),
        };
        return chain;
      };
      const res = await runMultidayShadowIfEnabled({ conn: mockConn, now: new Date('2026-12-18T09:40:00Z'), horizonDays: 10 });
      expect(res.status).toBe('shadow');
      expect(res.degraded).toBe(true);
      expect(res.moves).toEqual([]);
      expect(res.lockedUnits).toBe(2);
      // Out of time before it read the schedule: no saving is known, which is not a saving of zero.
      const late = await runMultidayShadowIfEnabled({ conn: mockConn, now: new Date('2026-12-18T09:40:00Z'), horizonDays: 10, solverOptions: { timeBudgetMs: 0 } });
      expect(late.savedDriveMin).toBeNull();
    } finally {
      if (prev === undefined) delete process.env.GATE_AUTO_DISPATCH_MULTIDAY_SOLVER;
      else process.env.GATE_AUTO_DISPATCH_MULTIDAY_SOLVER = prev;
    }
  });

  test('handles secondary property preference overrides and catalog-linked assessments without crashing', async () => {
    const prev = process.env.GATE_AUTO_DISPATCH_MULTIDAY_SOLVER;
    try {
      process.env.GATE_AUTO_DISPATCH_MULTIDAY_SOLVER = 'shadow';
      const mockConn = (table) => {
        const data = {
          technicians: [{ id: 'tech-1', name: 'Adam', shift_start: '08:00', shift_end: '17:00', work_days: [3, 4, 5, 6, 0] }],
          scheduled_services: [
            {
              id: 'assess-1', status: 'confirmed', scheduled_date: '2026-12-24', window_start: '09:00', window_end: '11:00',
              technician_id: 'tech-1', customer_id: 'c-1', property_id: 'prop-2', lat: 27.588, lng: -82.426,
              service_type: 'Custom Consult Name', catalog_service_key: 'lawn_inspection', is_recurring: true, customer_active: true,
            },
          ],
          property_preferences: [{ customer_id: 'c-1', preferred_day: 'thursday', mowing_days: 'wednesday' }],
          property_preference_overrides: [{ property_id: 'prop-2', customer_id: 'c-1', overrides: { mowing_days: 'friday' } }],
        };
        const rows = data[table] || [];
        const chain = {
          leftJoin: () => chain, where: () => chain, whereNull: () => chain, whereNotNull: () => chain,
          whereIn: () => chain, whereNotIn: () => chain, whereBetween: () => chain, whereRaw: () => chain,
          groupBy: () => chain, orderBy: () => chain,
          select: () => (table === 'scheduled_services' ? chain : Promise.resolve(rows)),
          limit: () => Promise.resolve(rows),
          first: () => Promise.resolve(null),
          then: (res, rej) => Promise.resolve(rows).then(res, rej),
        };
        return chain;
      };
      const res = await runMultidayShadowIfEnabled({ conn: mockConn, now: new Date('2026-12-18T09:40:00Z'), horizonDays: 10 });
      expect(res.status).toBe('shadow');
      expect(res.lockedUnits).toBe(1);
      expect(res.moves).toEqual([]);
    } finally {
      if (prev === undefined) delete process.env.GATE_AUTO_DISPATCH_MULTIDAY_SOLVER;
      else process.env.GATE_AUTO_DISPATCH_MULTIDAY_SOLVER = prev;
    }
  });

  test('deducts tech_schedule_blocks and timed calendar_reminders from shadow day capacity and blocks destination days', async () => {
    const mockConn = (table) => {
      const data = {
        technicians: [{ id: 'tech-1', name: 'Adam', shift_start: '08:00', shift_end: '17:00', work_days: [3, 4, 5, 6, 0] }],
        scheduled_services: [],
        tech_schedule_blocks: [{ id: 'blk-1', date: '2026-12-23', technician_id: 'tech-1', start_time: '10:00:00', end_time: '13:00:00', title: 'Doctor' }],
        calendar_reminders: [{ id: 'rem-1', reminder_date: '2026-12-24', assigned_to_id: 'tech-1', reminder_time: '14:00:00', duration_minutes: 60, status: 'active', title: 'Vendor walk' }],
      };
      const rows = data[table] || [];
      const chain = {
        leftJoin: () => chain, where: () => chain, whereNot: () => chain, whereNull: () => chain, whereNotNull: () => chain,
        whereIn: () => chain, whereNotIn: () => chain, whereBetween: () => chain, whereRaw: () => chain,
        groupBy: () => chain, orderBy: () => chain,
        select: () => (table === 'scheduled_services' ? chain : Promise.resolve(rows)),
        limit: () => Promise.resolve(rows),
        first: () => Promise.resolve(null),
        then: (res, rej) => Promise.resolve(rows).then(res, rej),
      };
      return chain;
    };
    const snap = await loadShadowSnapshot(mockConn, new Date('2026-12-18T09:40:00Z'), 8);
    expect(snap.degraded).toBe(false);
    const dec23 = snap.days.find((d) => d.date === '2026-12-23');
    const dec24 = snap.days.find((d) => d.date === '2026-12-24');
    const dec25 = snap.days.find((d) => d.date === '2026-12-25');
    expect(dec23.isBlackout).toBe(true);
    expect(dec23.maxWorkMin).toBe(360); // 540 - 180
    expect(dec24.isBlackout).toBe(true);
    expect(dec24.maxWorkMin).toBe(480); // 540 - 60
    expect(dec25.isBlackout).toBe(false);
    expect(dec25.maxWorkMin).toBe(540);
  });

  test('keeps a visit off a day whose hours cannot hold it', async () => {
    const busyRow = (id, start, end) => ({
      id, scheduled_date: '2026-12-24', technician_id: 'tech-1', status: 'confirmed',
      window_start: start, window_end: end, estimated_duration_minutes: 120,
      lat: 27.588, lng: -82.426, customer_id: `c-${id}`, service_type: 'Pest Control',
    });
    // Destination day 2026-12-24 is completely packed 08:00-17:00 with locked 2h appointments
    const rawRows = [
      busyRow('b1', '08:00', '10:00'),
      busyRow('b2', '10:00', '12:00'),
      busyRow('b3', '12:00', '14:00'),
      busyRow('b4', '14:00', '16:00'),
      busyRow('b5', '16:00', '17:00'),
      { id: 'mover', scheduled_date: '2026-12-23', technician_id: 'tech-1', status: 'confirmed', window_start: '09:00', window_end: '11:00', estimated_duration_minutes: 60, lat: 27.588, lng: -82.426, customer_id: 'c-m', service_type: 'Pest Control' },
    ];
    const snapshot = {
      rawRows, dayBlocks: [],
      days: [{ date: '2026-12-24', technicianId: 'tech-1', setHours: true, shiftStartMin: 8 * 60, shiftEndMin: 17 * 60, startPoint: { lat: 27.4331, lng: -82.4057 } }],
    };
    const refusedOn = async (moves, snap) => (await checkPlanHours(moves, { ...snap, stops: snap.rawRows.map((r) => ({ id: r.id, locked: r.id.startsWith('b') })) }))
      .rejected.map((r) => `${r.id} ${r.date}`);
    const rejected = await refusedOn(
      [{ serviceId: 'mover', fromDate: '2026-12-23', toDate: '2026-12-24', fromTechId: 'tech-1', toTechId: 'tech-1' }],
      snapshot,
    );
    expect(rejected).toEqual(['mover 2026-12-24']);

    // Co-visit pair preserves aggregate work duration in simRows and honors technician shiftEndMin
    const shortShiftSnap = {
      rawRows: [
        { id: 'co-1', visit_id: 'vg-1', scheduled_date: '2026-12-23', technician_id: 'tech-1', status: 'confirmed', window_start: '09:00', window_end: '10:00', estimated_duration_minutes: 60, lat: 27.588, lng: -82.426, customer_id: 'c-1', service_type: 'Custom A' },
        { id: 'co-2', visit_id: 'vg-1', scheduled_date: '2026-12-23', technician_id: 'tech-1', status: 'confirmed', window_start: '09:00', window_end: '10:00', estimated_duration_minutes: 60, lat: 27.588, lng: -82.426, customer_id: 'c-1', service_type: 'Custom B' },
        { id: 'next-m', scheduled_date: '2026-12-23', technician_id: 'tech-1', status: 'confirmed', window_start: '10:00', window_end: '11:00', estimated_duration_minutes: 60, lat: 27.589, lng: -82.425, customer_id: 'c-2', service_type: 'Custom C' },
      ],
      dayBlocks: [],
      // Shift 08:00-11:00 (180 min) can fit the 120-min co-visit pair (plus travel from HQ) but NOT another 60-min stop after it
      days: [{ date: '2026-12-24', technicianId: 'tech-1', setHours: true, shiftStartMin: 8 * 60, shiftEndMin: 11 * 60, startPoint: { lat: 27.4331, lng: -82.4057 } }],
    };
    const coRej = await refusedOn(
      [
        { serviceId: 'co-1', fromDate: '2026-12-23', toDate: '2026-12-24', fromTechId: 'tech-1', toTechId: 'tech-1' },
        { serviceId: 'co-2', fromDate: '2026-12-23', toDate: '2026-12-24', fromTechId: 'tech-1', toTechId: 'tech-1' },
        { serviceId: 'next-m', fromDate: '2026-12-23', toDate: '2026-12-24', fromTechId: 'tech-1', toTechId: 'tech-1' },
      ],
      shortShiftSnap,
    );
    expect(coRej.length).toBeGreaterThan(0);

    // Sub-60-min recurring co-visit (lawn 20m + mosquito 30m = 50m) preserves aggregate 50m on initial check
    const sub60Snap = {
      rawRows: [
        { id: 'lm-1', visit_id: 'vg-50', scheduled_date: '2026-12-23', technician_id: 'tech-1', status: 'confirmed', window_start: '09:00', window_end: '10:00', is_recurring: true, lat: 27.4331, lng: -82.4057, customer_id: 'c-5', service_type: 'Lawn Care' },
        { id: 'lm-2', visit_id: 'vg-50', scheduled_date: '2026-12-23', technician_id: 'tech-1', status: 'confirmed', window_start: '09:00', window_end: '10:00', is_recurring: true, lat: 27.4331, lng: -82.4057, customer_id: 'c-5', service_type: 'Mosquito Control' },
      ],
      dayBlocks: [],
      // Shift 08:00-08:40 (40 min) fits 20m alone but CANNOT fit the combined 50m co-visit
      days: [{ date: '2026-12-24', technicianId: 'tech-1', setHours: true, shiftStartMin: 8 * 60, shiftEndMin: 8 * 60 + 40, startPoint: { lat: 27.4331, lng: -82.4057 } }],
    };
    const sub60Rej = await refusedOn(
      [
        { serviceId: 'lm-1', fromDate: '2026-12-23', toDate: '2026-12-24', fromTechId: 'tech-1', toTechId: 'tech-1' },
        { serviceId: 'lm-2', fromDate: '2026-12-23', toDate: '2026-12-24', fromTechId: 'tech-1', toTechId: 'tech-1' },
      ],
      sub60Snap,
    );
    expect(sub60Rej).toEqual(['lm-1 2026-12-24', 'lm-2 2026-12-24']);
  });

  describe('a day read at its hours', () => {
    const HOME = { lat: 27.4331, lng: -82.4057 };
    const SOUTH = { lat: 27.25, lng: -82.45 };
    const row = (id, date, hour, at, extra = {}) => ({
      id, scheduled_date: date, technician_id: 'tech-1', status: 'confirmed', window_start: `${String(hour).padStart(2, '0')}:00`, window_end: `${String(hour + 1).padStart(2, '0')}:00`,
      estimated_duration_minutes: 45, ...at, customer_id: `c-${id}`, service_type: 'Custom', ...extra,
    });
    const snap = (rawRows, lockedIds) => ({
      rawRows, stops: rawRows.map((r) => ({ id: r.id, locked: lockedIds.includes(r.id) })),
      days: ['2026-12-23', '2026-12-24'].map((date) => ({ date, technicianId: 'tech-1', setHours: false, shiftStartMin: 480, shiftEndMin: 1080, startPoint: HOME })),
    });
    const join = [{ serviceId: 'mover', fromDate: '2026-12-23', toDate: '2026-12-24', fromTechId: 'tech-1', toTechId: 'tech-1' }];
    const GATES = { GATE_SHARED_ARRIVAL_WINDOWS: 'false', GATE_SCHEDULING_CAPACITY: 'true' };
    const saved = {};
    beforeEach(() => { for (const key of Object.keys(GATES)) { saved[key] = process.env[key]; process.env[key] = GATES[key]; } });
    afterEach(() => { for (const key of Object.keys(GATES)) { if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key]; } });

    test('one home with two promised hours keeps both', async () => {
      const sameHome = { customer_id: 'c-home', property_id: 'p-home' };
      const rows = [row('am', '2026-12-24', 8, HOME, sameHome), row('pm', '2026-12-24', 15, HOME, sameHome), row('mover', '2026-12-23', 9, HOME)];
      const { hours } = await checkPlanHours(join, snap(rows, ['am', 'pm']));
      expect([hours.get('am'), hours.get('pm')]).toEqual([480, 900]);
    });

    test.each([['the short one first', ['short', 'long']], ['the long one first', ['long', 'short']]])('two services at one home hold the longer window, %s', async (_, order) => {
      const home = { customer_id: 'c-home', property_id: 'p-home', is_recurring: true, service_type: 'Quarterly Pest Control Service' };
      const pair = { short: row('short', '2026-12-24', 9, HOME, home), long: row('long', '2026-12-24', 9, HOME, { ...home, window_end: '12:00' }) };
      const others = [8, 12, 13, 14, 15, 16, 17].map((h) => row(`l${h}`, '2026-12-24', h, HOME, { estimated_duration_minutes: 30 }));
      const rows = [...order.map((id) => pair[id]), ...others, row('mover', '2026-12-23', 9, HOME, { estimated_duration_minutes: 30 })];
      expect((await checkPlanHours(join, snap(rows, rows.slice(0, -1).map((r) => r.id)))).rejected).toEqual([{ id: 'mover', date: '2026-12-24' }]);
    });

    test('a detour that locked hours already force today is not charged to the plan', async () => {
      const rows = [
        row('l1', '2026-12-24', 8, HOME), row('l2', '2026-12-24', 10, SOUTH), row('l3', '2026-12-24', 12, HOME), row('l4', '2026-12-24', 14, SOUTH),
        row('mover', '2026-12-23', 9, SOUTH),
      ];
      // The visit's own day was one round trip south; on the 24th the van is already beside it.
      const roundTrip = await savedAtHours([{ ...join[0], toDate: '2026-12-24' }], snap(rows.filter((r) => r.id !== 'l1' && r.id !== 'l3' && r.id !== 'l4'), ['l2']));
      expect(roundTrip).toBeGreaterThan(20);
      expect(await savedAtHours(join, snap(rows, ['l1', 'l2', 'l3', 'l4']))).toBeCloseTo(roundTrip, 0);
    });

    test('a visit takes the one free hour of a day with nine locked hours', async () => {
      const north = (i) => ({ lat: HOME.lat + (i % 2 ? 0.01 : 0.001), lng: HOME.lng });
      const rows = [...Array(9).keys()].map((i) => row(`l${i}`, '2026-12-24', 9 + i, north(i), { estimated_duration_minutes: 30 }));
      rows.push(row('mover', '2026-12-23', 9, { lat: HOME.lat - 0.005, lng: HOME.lng }, { estimated_duration_minutes: 30 }));
      const plan = await checkPlanHours(join, snap(rows, rows.slice(0, 9).map((r) => r.id)));
      expect(plan.rejected).toEqual([]);
      expect(plan.hours.get('mover')).toBe(480);
    });
  });
});
