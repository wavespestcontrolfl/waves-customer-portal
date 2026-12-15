'use strict';

jest.mock('../services/bouncie-truck-stops', () => ({
  loadTruckStops: jest.fn(),
}));

const { loadTruckStops } = require('../services/bouncie-truck-stops');
const {
  compareGpsToVisit,
  summarizeVisitProof,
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
      // Far away stop (other customer) — must be ignored and never returned
      { lat: 27.4989, lng: -82.5748, startMs: Date.parse('2026-12-10T13:00:00.000Z'), endMs: Date.parse('2026-12-10T13:25:00.000Z'), minutes: 25 },
      // Matching stop at customer pin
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

  test('flags mismatch when GPS arrival differs from visit record by more than 15 minutes', () => {
    const res = compareGpsToVisit(
      { startMs: Date.parse('2026-12-10T14:00:00.000Z'), endMs: Date.parse('2026-12-10T14:25:00.000Z') },
      Date.parse('2026-12-10T15:00:00.000Z'),
      Date.parse('2026-12-10T15:25:00.000Z'),
    );
    expect(res).toEqual({ status: 'mismatch', matches: false });
  });

  test('getCustomerVisitGpsProof reads scheduled_services and caches per-day truck stops', async () => {
    const visits = [
      {
        id: 'v-10',
        scheduled_date: '2026-12-14',
        service_type: 'Lawn Care',
        status: 'completed',
        arrived_at: '2026-12-14T16:00:00.000Z',
        completed_at: '2026-12-14T16:25:00.000Z',
        tech_name: 'Synthetic Tech',
        bouncie_imei: 'imei-1',
        customer_lat: 27.3364,
        customer_lng: -82.5307,
      },
    ];
    loadTruckStops.mockResolvedValueOnce([
      { lat: 27.3364, lng: -82.5307, startMs: Date.parse('2026-12-14T16:01:00.000Z'), endMs: Date.parse('2026-12-14T16:26:00.000Z'), minutes: 25 },
    ]);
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
        then: (resolve) => resolve(table === 'reschedule_log' ? [{ scheduled_service_id: 'v-10', total: '2' }] : visits),
      };
      return chain;
    };

    const result = await getCustomerVisitGpsProof({
      customerId: '10000000-0000-4000-8000-000000000001',
      days: 7,
      conn: mockConn,
      now: new Date('2026-12-15T07:00:00.000Z'),
    });
    expect(result.window_days).toBe(7);
    expect(result.visits).toHaveLength(1);
    expect(result.visits[0]).toMatchObject({
      visit_id: 'v-10',
      gps_status: 'matched',
      gps_matches_visit_record: true,
      reschedule_count: 2,
    });
    expect(loadTruckStops).toHaveBeenCalledTimes(1);
  });
});
