'use strict';

jest.mock('../services/bouncie-truck-stops', () => ({
  loadTruckStops: jest.fn(),
}));

const { loadTruckStops } = require('../services/bouncie-truck-stops');
const { etDayBounds } = require('../services/visit-gps-context');
const {
  compareGpsToVisit,
  summarizeVisitProof,
  resolveVisitPin,
  visitEvidenceDays,
  truckTimeFor,
  getCustomerVisitGpsProof,
} = require('../services/bouncie-visit-proof');

describe('bouncie-visit-proof', () => {
  beforeEach(() => jest.clearAllMocks());

  test('matches GPS stop within 175m and 15m tolerance without exposing raw coordinates', () => {
    const visit = {
      id: 'v-1',
      scheduled_date: '2026-12-10',
      service_type: 'General Pest Control',
      status: 'completed',
      tech_name: 'Synthetic Tech',
      arrived_at: '2026-12-10T15:02:00.000Z',
      completed_at: '2026-12-10T15:30:00.000Z',
      customer_lat: 27.3364,
      customer_lng: -82.5307,
    };
    const stops = [
      { lat: 27.4989, lng: -82.5748, startMs: Date.parse('2026-12-10T13:00:00.000Z'), endMs: Date.parse('2026-12-10T13:25:00.000Z'), minutes: 25 },
      { lat: 27.3365, lng: -82.5306, startMs: Date.parse('2026-12-10T15:00:00.000Z'), endMs: Date.parse('2026-12-10T15:28:00.000Z'), minutes: 28 },
    ];
    const summary = summarizeVisitProof(visit, stops, 1);
    expect(summary).toEqual({
      visit_id: 'v-1',
      scheduled_date: '2026-12-10',
      service_type: 'General Pest Control',
      status: 'completed',
      technician: 'Synthetic Tech',
      visit_arrived_at: '2026-12-10T15:02:00.000Z',
      visit_completed_at: '2026-12-10T15:30:00.000Z',
      gps_arrived_at: '2026-12-10T15:00:00.000Z',
      gps_departed_at: '2026-12-10T15:28:00.000Z',
      gps_duration_minutes: 28,
      gps_status: 'matched',
      gps_matches_visit_record: true,
      reschedule_count: 1,
    });
    expect(JSON.stringify(summary)).not.toContain('27.336');
    expect(JSON.stringify(summary)).not.toContain('-82.53');
    expect(JSON.stringify(summary)).not.toContain('27.498');
  });

  test('guards primary-pin fallback for secondary properties and divergent stamped addresses', () => {
    // Secondary property without its own pin must NOT fall back to customer primary coordinates
    expect(resolveVisitPin({
      property_id: 'prop-2',
      property_is_primary: false,
      customer_lat: 27.3364,
      customer_lng: -82.5307,
    })).toBeNull();
    // Stamped service address that diverges from customer address must NOT fall back to primary pin
    expect(resolveVisitPin({
      service_address_line1: '999 Other Ln',
      service_address_city: 'Sarasota',
      service_address_zip: '34232',
      customer_address_line1: '100 Main St',
      customer_city: 'Bradenton',
      customer_zip: '34205',
      customer_lat: 27.3364,
      customer_lng: -82.5307,
    })).toBeNull();
  });

  test('flags mismatch when GPS arrival differs from visit record by more than 15 minutes', () => {
    const res = compareGpsToVisit(
      { startMs: Date.parse('2026-12-10T14:00:00.000Z'), endMs: Date.parse('2026-12-10T14:25:00.000Z') },
      Date.parse('2026-12-10T15:00:00.000Z'),
      Date.parse('2026-12-10T15:25:00.000Z'),
    );
    expect(res).toEqual({ status: 'mismatch', matches: false });
  });

  test('prefers stop satisfying both arrival and departure tolerances and matches completion-only against stop departure', () => {
    const baseVisit = {
      id: 'v-multi',
      scheduled_date: '2026-12-10',
      service_type: 'General Pest Control',
      status: 'completed',
      tech_name: 'Synthetic Tech',
      arrived_at: '2026-12-10T15:00:00.000Z',
      completed_at: '2026-12-10T15:30:00.000Z',
      customer_lat: 27.3364,
      customer_lng: -82.5307,
    };
    const stops = [
      { lat: 27.3364, lng: -82.5307, startMs: Date.parse('2026-12-10T15:00:00.000Z'), endMs: Date.parse('2026-12-10T15:06:00.000Z'), minutes: 6 },
      { lat: 27.3364, lng: -82.5307, startMs: Date.parse('2026-12-10T15:12:00.000Z'), endMs: Date.parse('2026-12-10T15:32:00.000Z'), minutes: 20 },
    ];
    const matched = summarizeVisitProof(baseVisit, stops, 0);
    expect(matched.gps_status).toBe('matched');
    expect(matched.gps_matches_visit_record).toBe(true);
    expect(matched.gps_arrived_at).toBe('2026-12-10T15:12:00.000Z');
    expect(matched.gps_departed_at).toBe('2026-12-10T15:32:00.000Z');

    // Completion-only visit compares completed_at against stop departure (endMs), not arrival (startMs)
    const completionOnly = summarizeVisitProof({ ...baseVisit, arrived_at: null }, stops, 0);
    expect(completionOnly.gps_status).toBe('matched');
    expect(completionOnly.gps_matches_visit_record).toBe(true);
    expect(completionOnly.gps_departed_at).toBe('2026-12-10T15:32:00.000Z');
  });

  test('uses exact ET midnight bounds, loads worked-day stops, and rejects visits predating tracker remap', async () => {
    expect(visitEvidenceDays({
      scheduled_date: '2026-12-12',
      arrived_at: '2026-12-13T16:00:00.000Z',
      completed_at: '2026-12-13T16:25:00.000Z',
    })).toEqual(['2026-12-12', '2026-12-13']);

    const visits = [
      {
        id: 'v-worked-next-day',
        scheduled_date: '2026-12-12',
        service_type: 'Lawn Care',
        status: 'completed',
        arrived_at: '2026-12-13T16:00:00.000Z',
        completed_at: '2026-12-13T16:25:00.000Z',
        tech_name: 'Synthetic Tech',
        bouncie_imei: 'imei-1',
        bouncie_imei_changed_at: '2026-12-01T00:00:00.000Z',
        customer_lat: 27.3364,
        customer_lng: -82.5307,
      },
      {
        id: 'v-before-remap',
        scheduled_date: '2026-12-10',
        service_type: 'Pest Control',
        status: 'completed',
        arrived_at: '2026-12-10T15:00:00.000Z',
        completed_at: '2026-12-10T15:25:00.000Z',
        tech_name: 'Synthetic Tech',
        bouncie_imei: 'imei-2',
        bouncie_imei_changed_at: '2026-12-11T12:00:00.000Z',
        customer_lat: 27.3364,
        customer_lng: -82.5307,
      },
    ];
    loadTruckStops
      .mockResolvedValueOnce([]) // 2026-12-12 scheduled day has no stop
      .mockResolvedValueOnce([
        { lat: 27.3364, lng: -82.5307, startMs: Date.parse('2026-12-13T16:01:00.000Z'), endMs: Date.parse('2026-12-13T16:26:00.000Z'), minutes: 25 },
      ]); // 2026-12-13 worked day has the real stop
    const mockConn = (table) => {
      const chain = {
        leftJoin: () => chain,
        where: () => chain,
        whereBetween: () => chain,
        whereIn: () => chain,
        groupBy: () => chain,
        orderBy: () => chain,
        limit: () => chain,
        select: () => chain,
        count: () => chain,
        then: (resolve) => resolve(table === 'reschedule_log' ? [{ scheduled_service_id: 'v-worked-next-day', total: '2' }] : visits),
      };
      return chain;
    };

    const result = await getCustomerVisitGpsProof({
      customerId: '10000000-0000-4000-8000-000000000001',
      days: 7,
      conn: mockConn,
      now: new Date('2026-12-15T07:00:00.000Z'),
    });
    expect(result.visits[0]).toMatchObject({
      visit_id: 'v-worked-next-day',
      gps_status: 'matched',
      gps_matches_visit_record: true,
      reschedule_count: 2,
    });
    // Tracker remapped after 2026-12-10 -> rejected cleanly without loading imei-2 stops
    expect(result.visits[1]).toMatchObject({
      visit_id: 'v-before-remap',
      gps_status: 'tracker_remapped',
      gps_matches_visit_record: null,
    });
    // Exact 24-hour ET midnight window from etDayBounds (not 31-hour addETDays drift)
    const expectedBounds = etDayBounds('2026-12-12');
    expect(loadTruckStops).toHaveBeenCalledTimes(2);
    expect(loadTruckStops.mock.calls[0][2]).toMatchObject({ fromMs: expectedBounds.startMs, toMs: expectedBounds.endMs });
  });
});

describe('truckTimeFor: what the truck says about one visit', () => {
  const HERE = { startLat: 27.4, startLng: -82.5, endLat: 27.4, endLng: -82.5 };
  const AWAY = { startLat: 27.2, startLng: -82.3, endLat: 27.2, endLng: -82.3 };
  const ms = (clock) => Date.parse(`2026-12-10T${clock}:00-05:00`);
  // A trip that begins at one place and ends at another.
  const trip = (from, to, start, end) => ({ startLat: from.endLat, startLng: from.endLng, endLat: to.endLat, endLng: to.endLng, startMs: ms(start), endMs: ms(end) });
  const visit = (arrived = '10:00') => ({ customer_lat: 27.4, customer_lng: -82.5, arrived_at: arrived && new Date(ms(arrived)) });

  test('the time between getting there and leaving', () => {
    expect(truckTimeFor(visit(), [trip(AWAY, HERE, '09:40', '10:00'), trip(HERE, AWAY, '10:25', '10:40')]))
      .toEqual({ from: new Date(ms('10:00')).toISOString(), to: new Date(ms('10:25')).toISOString(), minutes: 25 });
  });
  test('a drive-by of 3 minutes reads as 3 minutes, not as a visit', () => {
    expect(truckTimeFor(visit(), [trip(AWAY, HERE, '09:40', '10:00'), trip(HERE, AWAY, '10:03', '10:20')]).minutes).toBe(3);
  });
  test('moved along the street and parked again is one time there', () => {
    expect(truckTimeFor(visit(), [trip(AWAY, HERE, '09:40', '10:00'), trip(HERE, HERE, '10:12', '10:13'), trip(HERE, AWAY, '10:30', '10:40')]).minutes).toBe(30);
  });
  test.each([
    ['a stop at another address in between', [trip(HERE, AWAY, '10:10', '10:11'), trip(AWAY, HERE, '10:11', '10:12')], '10:12'],
    ['a longer drive that ends back here', [trip(HERE, HERE, '10:10', '10:18')], '10:18'],
  ])('%s keeps the two times apart', (_name, between, back) => {
    const trips = [trip(AWAY, HERE, '09:40', '10:00'), ...between, trip(HERE, AWAY, '10:30', '10:40')];
    expect(truckTimeFor(visit(), trips).minutes).toBe(10);
    expect(truckTimeFor(visit(back), trips).from).toBe(new Date(ms(back)).toISOString());
  });
  test('two times that day: the one nearest the arrival, else the longest', () => {
    const trips = [trip(AWAY, HERE, '09:40', '10:00'), trip(HERE, AWAY, '10:15', '10:30'), trip(AWAY, HERE, '14:00', '14:10'), trip(HERE, AWAY, '15:00', '15:20')];
    expect(truckTimeFor(visit('10:01'), trips).minutes).toBe(15);
    expect(truckTimeFor(visit(null), trips).minutes).toBe(50);
  });
  test('never at the pin: not seen, a fact about the truck only', () => {
    expect(truckTimeFor(visit(), [trip(AWAY, AWAY, '09:00', '09:30')])).toEqual({ seen: false });
  });
  test.each([
    ['no trips that day', visit(), []],
    ['no pin', { arrived_at: new Date(ms('10:00')) }, [trip(AWAY, AWAY, '09:00', '09:30')]],
    ['still parked there', visit(), [trip(AWAY, HERE, '09:40', '10:00')]],
    ['a lost trip: the next one begins somewhere else', visit(), [trip(AWAY, HERE, '09:40', '10:00'), trip(AWAY, AWAY, '16:00', '16:20')]],
  ])('%s: says nothing', (_name, v, trips) => expect(truckTimeFor(v, trips)).toBeNull());
});
