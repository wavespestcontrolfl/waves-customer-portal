'use strict';

jest.mock('../services/bouncie-visit-proof', () => ({
  getCustomerVisitGpsProof: jest.fn(),
}));

const { getCustomerVisitGpsProof } = require('../services/bouncie-visit-proof');
const { CHECKING_WITH_TECH_COPY, buildCustomerVisitGpsProof } = require('../services/visit-gps-proof');

describe('visit-gps-proof (GATE_CUSTOMER_GPS_VISIT_TIMES)', () => {
  const prevGate = process.env.GATE_CUSTOMER_GPS_VISIT_TIMES;

  beforeEach(() => {
    jest.clearAllMocks();
    delete process.env.GATE_CUSTOMER_GPS_VISIT_TIMES;
  });

  afterAll(() => {
    if (prevGate === undefined) delete process.env.GATE_CUSTOMER_GPS_VISIT_TIMES;
    else process.env.GATE_CUSTOMER_GPS_VISIT_TIMES = prevGate;
  });

  test('stays dark by default with zero GPS/DB calls when GATE_CUSTOMER_GPS_VISIT_TIMES is unset', async () => {
    const res = await buildCustomerVisitGpsProof({ customerId: 'cust-1' });
    expect(res).toEqual({
      enabled: false,
      status: 'gate_off',
      customerCopy: null,
      raiseAdminAlert: false,
      visitId: null,
    });
    expect(getCustomerVisitGpsProof).not.toHaveBeenCalled();
  });

  test('states ET arrival and departure clock times ONLY when BOTH visit and GPS timestamps agree, using actual worked ET date and zero coordinates', async () => {
    process.env.GATE_CUSTOMER_GPS_VISIT_TIMES = 'true';
    getCustomerVisitGpsProof.mockResolvedValue({
      visits: [{
        visit_id: 'v-101',
        scheduled_date: '2026-12-10', // scheduled Dec 10, actually worked Dec 11
        visit_arrived_at: '2026-12-11T15:02:00.000Z',
        visit_completed_at: '2026-12-11T15:30:00.000Z',
        gps_arrived_at: '2026-12-11T15:00:00.000Z', // 10:00 AM EST Dec 11
        gps_departed_at: '2026-12-11T15:28:00.000Z', // 10:28 AM EST Dec 11
        gps_status: 'matched',
        gps_matches_visit_record: true,
        lat: 27.3364,
        lng: -82.5307,
      }],
    });
    const res = await buildCustomerVisitGpsProof({ customerId: 'cust-1' });
    expect(res).toMatchObject({
      enabled: true,
      status: 'matched',
      raiseAdminAlert: false,
      alertDelivered: false,
      visitId: 'v-101',
    });
    expect(res.customerCopy).toContain('10:00 AM');
    expect(res.customerCopy).toContain('10:28 AM');
    expect(res.customerCopy).toContain('December 11');
    expect(res.customerCopy).not.toContain('December 10');
    expect(res.customerCopy).not.toContain('27.33');
    expect(res.customerCopy).not.toContain('-82.53');

    // Arrival-only, completion-only, or cross-day GPS records must return status 'unverified' (never 'matched')
    for (const partial of [
      { visit_arrived_at: '2026-12-11T15:02:00.000Z', visit_completed_at: null },
      { visit_arrived_at: null, visit_completed_at: '2026-12-11T15:30:00.000Z' },
      {
        visit_arrived_at: '2026-12-11T04:50:00.000Z',
        visit_completed_at: '2026-12-11T05:15:00.000Z',
        gps_arrived_at: '2026-12-11T04:50:00.000Z', // 11:50 PM EST Dec 10
        gps_departed_at: '2026-12-11T05:15:00.000Z', // 12:15 AM EST Dec 11
      },
      {
        visit_arrived_at: '2026-12-11T04:55:00.000Z', // 11:55 PM EST Dec 10 (differs from GPS ET day Dec 11)
        visit_completed_at: '2026-12-11T05:20:00.000Z',
        gps_arrived_at: '2026-12-11T05:02:00.000Z', // 12:02 AM EST Dec 11
        gps_departed_at: '2026-12-11T05:22:00.000Z', // 12:22 AM EST Dec 11
      },
    ]) {
      getCustomerVisitGpsProof.mockResolvedValueOnce({
        visits: [{
          visit_id: 'v-partial',
          scheduled_date: '2026-12-11',
          gps_arrived_at: '2026-12-11T15:00:00.000Z',
          gps_departed_at: '2026-12-11T15:28:00.000Z',
          ...partial,
          gps_status: 'matched',
          gps_matches_visit_record: true,
        }],
      });
      const out = await buildCustomerVisitGpsProof({ customerId: 'cust-1' });
      expect(out.status).toBe('unverified');
      expect(out.customerCopy).toBe(CHECKING_WITH_TECH_COPY);
    }
  });

  test('disagreement falls back to checking with the tech, fires a deduped Schedule admin alert even under GATE_ADMIN_BELL_POLICY, and surfaces persistence failures', async () => {
    process.env.GATE_CUSTOMER_GPS_VISIT_TIMES = 'true';
    const prevBellPolicy = process.env.GATE_ADMIN_BELL_POLICY;
    process.env.GATE_ADMIN_BELL_POLICY = 'true';
    getCustomerVisitGpsProof.mockResolvedValue({
      visits: [{
        visit_id: 'v-mismatch',
        scheduled_date: '2026-12-10',
        gps_arrived_at: '2026-12-10T14:00:00.000Z',
        gps_departed_at: '2026-12-10T14:25:00.000Z',
        gps_status: 'mismatch',
        gps_matches_visit_record: false,
      }],
    });
    const notifySpy = jest.spyOn(require('../services/notification-service'), 'notifyAdmin').mockResolvedValueOnce({ id: 'a-1' }).mockResolvedValueOnce(null);
    try {
      const res = await buildCustomerVisitGpsProof({ customerId: 'cust-1' });
      expect(res).toEqual({
        enabled: true,
        status: 'mismatch',
        customerCopy: CHECKING_WITH_TECH_COPY,
        raiseAdminAlert: true,
        alertDelivered: true,
        visitId: 'v-mismatch',
      });
      expect(res.customerCopy).not.toMatch(/\d{1,2}:\d{2}/);
      expect(notifySpy).toHaveBeenCalledWith(
        'schedule',
        'Schedule — Check visit and GPS time mismatch',
        expect.stringContaining('did not match'),
        expect.objectContaining({
          customerId: 'cust-1',
          dedupeKey: 'visit-gps-mismatch:v-mismatch',
          link: '/admin/dispatch?tab=schedule&date=2026-12-10&appointment=v-mismatch',
          metadata: expect.objectContaining({ scheduledServiceId: 'v-mismatch' }),
        }),
      );

      // Persistence failure (notifyAdmin returns null) sets alertDelivered: false so callers can retry
      const failedAlert = await buildCustomerVisitGpsProof({ customerId: 'cust-1' });
      expect(failedAlert).toMatchObject({ status: 'mismatch', raiseAdminAlert: true, alertDelivered: false });
    } finally {
      notifySpy.mockRestore();
      if (prevBellPolicy === undefined) delete process.env.GATE_ADMIN_BELL_POLICY;
      else process.env.GATE_ADMIN_BELL_POLICY = prevBellPolicy;
    }
  });

  test('skips cancelled/skipped visits (even by explicit visitId) and refuses same-worked-day ambiguity unless explicit visitId is supplied', async () => {
    process.env.GATE_CUSTOMER_GPS_VISIT_TIMES = 'true';
    getCustomerVisitGpsProof.mockResolvedValue({
      visits: [
        {
          visit_id: 'v-cancelled',
          status: 'cancelled',
          scheduled_date: '2026-12-11',
          visit_arrived_at: '2026-12-11T14:00:00.000Z',
          visit_completed_at: '2026-12-11T14:20:00.000Z',
          gps_arrived_at: '2026-12-11T14:00:00.000Z',
          gps_departed_at: '2026-12-11T14:20:00.000Z',
          gps_status: 'matched',
          gps_matches_visit_record: true,
        },
        {
          visit_id: 'v-prop-a',
          status: 'completed',
          scheduled_date: '2026-12-10', // scheduled Dec 10, actually worked Dec 11
          visit_arrived_at: '2026-12-11T15:00:00.000Z',
          visit_completed_at: '2026-12-11T15:25:00.000Z',
          gps_arrived_at: '2026-12-11T15:00:00.000Z',
          gps_departed_at: '2026-12-11T15:25:00.000Z',
          gps_status: 'matched',
          gps_matches_visit_record: true,
        },
        {
          visit_id: 'v-prop-b',
          status: 'completed',
          scheduled_date: '2026-12-11', // different scheduled_date, SAME actual worked ET day Dec 11
          visit_arrived_at: '2026-12-11T18:00:00.000Z',
          visit_completed_at: '2026-12-11T18:30:00.000Z',
          gps_arrived_at: '2026-12-11T18:00:00.000Z',
          gps_departed_at: '2026-12-11T18:30:00.000Z',
          gps_status: 'matched',
          gps_matches_visit_record: true,
        },
      ],
    });
    const cancelledExplicit = await buildCustomerVisitGpsProof({ customerId: 'cust-1', visitId: 'v-cancelled' });
    expect(cancelledExplicit).toMatchObject({ status: 'no_visit', customerCopy: CHECKING_WITH_TECH_COPY, visitId: null });

    const ambiguous = await buildCustomerVisitGpsProof({ customerId: 'cust-1' });
    expect(ambiguous).toMatchObject({ status: 'ambiguous_visit', customerCopy: CHECKING_WITH_TECH_COPY, visitId: null });

    const specific = await buildCustomerVisitGpsProof({ customerId: 'cust-1', visitId: 'v-prop-b' });
    expect(specific).toMatchObject({ status: 'matched', visitId: 'v-prop-b' });
    expect(specific.customerCopy).toContain('1:00 PM');
  });

  test('no_gps_stop, no_property_pin, and tracker_remapped return checking-with-tech fallback without alerting or quoting times', async () => {
    process.env.GATE_CUSTOMER_GPS_VISIT_TIMES = 'true';
    for (const status of ['no_gps_stop', 'no_property_pin', 'tracker_remapped', 'gps_only']) {
      getCustomerVisitGpsProof.mockResolvedValueOnce({
        visits: [{
          visit_id: `v-${status}`,
          scheduled_date: '2026-12-10',
          gps_arrived_at: '2026-12-10T15:00:00.000Z',
          gps_departed_at: '2026-12-10T15:20:00.000Z',
          gps_status: status,
          gps_matches_visit_record: null,
        }],
      });
      const res = await buildCustomerVisitGpsProof({ customerId: 'cust-1' });
      expect(res).toEqual({
        enabled: true,
        status,
        customerCopy: CHECKING_WITH_TECH_COPY,
        raiseAdminAlert: false,
        alertDelivered: false,
        visitId: `v-${status}`,
      });
    }
  });
});
