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

  test('states ET arrival and departure clock times ONLY when GPS and visit record agree, exposing zero coordinates or IMEIs', async () => {
    process.env.GATE_CUSTOMER_GPS_VISIT_TIMES = 'true';
    getCustomerVisitGpsProof.mockResolvedValue({
      visits: [{
        visit_id: 'v-101',
        scheduled_date: '2026-12-10',
        gps_arrived_at: '2026-12-10T15:00:00.000Z', // 10:00 AM EST
        gps_departed_at: '2026-12-10T15:28:00.000Z', // 10:28 AM EST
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
      visitId: 'v-101',
    });
    expect(res.customerCopy).toContain('10:00 AM');
    expect(res.customerCopy).toContain('10:28 AM');
    expect(res.customerCopy).toContain('December 10');
    expect(res.customerCopy).not.toContain('27.33');
    expect(res.customerCopy).not.toContain('-82.53');
  });

  test('disagreement falls back to checking with the tech and fires a deduped Schedule admin alert', async () => {
    process.env.GATE_CUSTOMER_GPS_VISIT_TIMES = 'true';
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
    const notifySpy = jest.spyOn(require('../services/notification-service'), 'notifyAdmin').mockResolvedValue({ id: 'a-1' });
    try {
      const res = await buildCustomerVisitGpsProof({ customerId: 'cust-1' });
      expect(res).toEqual({
        enabled: true,
        status: 'mismatch',
        customerCopy: CHECKING_WITH_TECH_COPY,
        raiseAdminAlert: true,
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
        }),
      );
    } finally {
      notifySpy.mockRestore();
    }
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
        visitId: `v-${status}`,
      });
    }
  });
});
