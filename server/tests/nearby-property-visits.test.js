/**
 * 14-day same-property nearby-visit lookup (owner ruling 2026-12-01).
 */
const { nearbyPropertyVisits, normalizeWholeHour } = require('../services/nearby-property-visits');

function makeDb(rows, { properties = [], arrivalByServiceId = {} } = {}) {
  const calls = [];
  const fn = (table) => {
    const entry = { table, where: [], whereNotIn: [], whereNull: [] };
    calls.push(entry);
    const chain = {
      leftJoin: jest.fn(() => chain),
      where: jest.fn((...args) => {
        if (typeof args[0] === 'function') args[0].call(chain, chain);
        else entry.where.push(args);
        return chain;
      }),
      orWhere: jest.fn(() => chain),
      whereNotIn: jest.fn((...args) => { entry.whereNotIn.push(args); return chain; }),
      whereNull: jest.fn((...args) => { entry.whereNull.push(args); return chain; }),
      orWhereNull: jest.fn(() => chain),
      orderBy: jest.fn(() => chain),
      limit: jest.fn(() => chain),
      select: jest.fn(async () => (table === 'customer_properties' ? properties : rows)),
    };
    return chain;
  };
  fn.raw = jest.fn((sql, bindings) => {
    if (String(sql).includes('reservation_arrival_start')) {
      const id = Array.isArray(bindings) ? bindings[0] : null;
      return Promise.resolve({ rows: [{ window_start: arrivalByServiceId[id] || null }] });
    }
    return sql;
  });
  fn._calls = calls;
  return fn;
}

describe('nearbyPropertyVisits (14-day booking heads-up)', () => {
  test('normalizeWholeHour accepts whole business hours and rejects off-hour or missing times', () => {
    expect(normalizeWholeHour('13:00:00')).toBe('13:00');
    expect(normalizeWholeHour('08:00')).toBe('08:00');
    expect(normalizeWholeHour('13:30')).toBeNull();
    expect(normalizeWholeHour(null)).toBeNull();
  });

  test('returns same-property upcoming visits within +-14 days clamped to today, sorted by proximity', async () => {
    const rows = [
      {
        id: 'v-far',
        property_id: 'prop-1',
        technician_id: 'tech-adam',
        technician_name: 'Adam',
        service_type: 'Tree & Shrub Care',
        status: 'pending',
        scheduled_day: '2026-12-18',
        window_start: '09:00:00',
        estimated_duration_minutes: 30,
      },
      {
        id: 'v-near',
        property_id: 'prop-1',
        technician_id: 'tech-adam',
        technician_name: 'Adam',
        service_type: 'Rodent Exclusion',
        status: 'confirmed',
        scheduled_day: '2026-12-09',
        window_start: '13:00:00',
        estimated_duration_minutes: 120,
      },
      {
        id: 'v-other-prop',
        property_id: 'prop-2',
        technician_id: 'tech-adam',
        technician_name: 'Adam',
        service_type: 'General Pest Control',
        status: 'confirmed',
        scheduled_day: '2026-12-10',
        window_start: '10:00:00',
        estimated_duration_minutes: 30,
      },
    ];
    const db = makeDb(rows);
    const result = await nearbyPropertyVisits(db, 'cust-1', {
      date: '2026-12-10',
      today: '2026-12-01',
      propertyId: 'prop-1',
      premiseMatcher: (row) => row.property_id === 'prop-1',
    });

    // Window clamps `since` to today (2026-12-01) instead of 2026-11-26, through 2026-12-24.
    expect(result.windowDays).toBe(14);
    expect(result.since).toBe('2026-12-01');
    expect(result.through).toBe('2026-12-24');
    // Different property excluded; nearest visit comes first.
    expect(result.count).toBe(2);
    expect(result.visits.map((v) => v.id)).toEqual(['v-near', 'v-far']);
    expect(result.visits[0]).toMatchObject({
      id: 'v-near',
      date: '2026-12-09',
      daysApart: 1,
      windowStart: '13:00',
      wholeHourStart: '13:00',
      serviceType: 'Rodent Exclusion',
      technicianId: 'tech-adam',
      technicianName: 'Adam',
    });
  });

  test('passes technicianId filter when operator chose a specific technician (protects two-tech split)', async () => {
    const db = makeDb([]);
    await nearbyPropertyVisits(db, 'cust-1', {
      date: '2026-12-10',
      today: '2026-12-01',
      propertyId: 'prop-1',
      technicianId: 'tech-2',
      premiseMatcher: () => true,
    });
    const ssCall = db._calls.find((c) => c.table === 'scheduled_services as ss');
    expect(ssCall.where).toContainEqual(['ss.technician_id', 'tech-2']);
  });

  test('resolves canonical reservation_arrival_start for sequential combined-booking members', async () => {
    const stamp = {
      version: 1,
      scheduledDate: '2026-12-14',
      arrivalWindowStart: '09:00',
      allocatedServiceIds: ['v-member-1', 'v-member-2'],
    };
    const rows = [
      {
        id: 'v-member-1',
        property_id: 'prop-1',
        technician_id: 'tech-adam',
        technician_name: 'Adam',
        service_type: 'General Pest Control',
        status: 'confirmed',
        scheduled_day: '2026-12-14',
        window_start: '09:00:00',
        reservation_service_mix: stamp,
        estimated_duration_minutes: 60,
      },
      {
        id: 'v-member-2',
        property_id: 'prop-1',
        technician_id: 'tech-adam',
        technician_name: 'Adam',
        service_type: 'Lawn Care',
        status: 'confirmed',
        scheduled_day: '2026-12-14',
        window_start: '10:00:00',
        reservation_service_mix: stamp,
        estimated_duration_minutes: 60,
      },
    ];
    const db = makeDb(rows, {
      arrivalByServiceId: { 'v-member-1': '09:00:00', 'v-member-2': '09:00:00' },
    });
    const result = await nearbyPropertyVisits(db, 'cust-1', {
      date: '2026-12-10',
      today: '2026-12-01',
      propertyId: 'prop-1',
      premiseMatcher: () => true,
    });

    expect(result.visits).toHaveLength(2);
    expect(result.visits[0]).toMatchObject({ id: 'v-member-1', windowStart: '09:00', wholeHourStart: '09:00' });
    expect(result.visits[1]).toMatchObject({ id: 'v-member-2', windowStart: '09:00', wholeHourStart: '09:00' });
    expect(db.raw).toHaveBeenCalledWith('SELECT reservation_arrival_start(?) AS window_start', ['v-member-2']);
  });

  describe('today', () => {
    beforeEach(() => { jest.useFakeTimers({ now: new Date('2026-12-24T21:31:00Z') }); }); // 4:31 PM ET
    afterEach(() => { jest.useRealTimers(); });
    const visit = (id, windowStart, day = '2026-12-24') => ({
      id, property_id: 'prop-1', service_type: 'Rodent Trapping Service', status: 'confirmed', scheduled_day: day, window_start: windowStart,
    });
    const lookup = (db) => nearbyPropertyVisits(db, 'cust-1', { date: '2026-12-27', propertyId: 'prop-1', premiseMatcher: () => true });

    test("a visit whose arrival hour has started is not offered; a later one and another day's are", async () => {
      const db = makeDb([visit('started', '16:00:00'), visit('later', '17:00:00'), visit('other-day', '09:00:00', '2026-12-28')]);
      expect((await lookup(db)).visits.map((v) => v.id)).toEqual(['other-day', 'later']);
    });

    test('a visit being driven to or worked on is not offered', async () => {
      const db = makeDb([]);
      await lookup(db);
      const ssCall = db._calls.find((c) => c.table === 'scheduled_services as ss');
      const statuses = ssCall.whereNotIn.find(([column]) => column === 'ss.status')[1];
      expect(statuses).toEqual(expect.arrayContaining(['en_route', 'on_site', 'completed']));
    });
  });
});
