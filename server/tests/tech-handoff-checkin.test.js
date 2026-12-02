'use strict';

jest.mock('../services/admin-alert-compose', () => ({
  raiseAdminAlert: jest.fn(async (cat, spec, opts) => ({ id: 'alert-1', category: cat, spec, opts })),
}));

const { raiseAdminAlert } = require('../services/admin-alert-compose');
const {
  DEDUPE_PREFIX,
  ALERT_CATEGORY,
  ALERT_DONE_WHEN,
  runTechHandoffCheckin,
} = require('../services/tech-handoff-checkin');
const { INTERNAL_TEST_CUSTOMER_IDS } = require('../services/internal-test-customers');

function makeChain(rows = []) {
  const c = {
    join: jest.fn(() => c),
    leftJoin: jest.fn(() => c),
    where: jest.fn(() => c),
    whereNotNull: jest.fn(() => c),
    whereIn: jest.fn(() => c),
    whereRaw: jest.fn(() => c),
    select: jest.fn(() => c),
    then: (res, rej) => Promise.resolve(rows).then(res, rej),
  };
  return c;
}

describe('tech-handoff-checkin', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test('alerts permanently once on first recurring visit with new tech, handling same-day repeat and rolling lookback', async () => {
    const now = new Date('2026-12-01T23:15:00.000Z');
    const candidates = [
      {
        id: 'visit-new-1',
        customer_id: 'cust-1',
        technician_id: 'tech-2',
        scheduled_date: '2026-11-30',
        window_start: '09:00',
        completed_at: '2026-12-01T00:10:00.000Z',
        is_recurring: true,
        service_type: 'Quarterly Pest Control',
        technician_name: 'Jordan Lee',
        first_name: 'Pat',
        last_name: 'Smith',
      },
      {
        id: 'visit-new-2',
        customer_id: 'cust-1',
        technician_id: 'tech-2',
        scheduled_date: '2026-11-30',
        window_start: '13:00',
        completed_at: '2026-12-01T00:30:00.000Z',
        is_recurring: true,
        service_type: 'Quarterly Pest Control',
        technician_name: 'Jordan Lee',
        first_name: 'Pat',
        last_name: 'Smith',
      },
      {
        id: 'visit-repeat',
        customer_id: 'cust-2',
        technician_id: 'tech-2',
        scheduled_date: '2026-12-01',
        window_start: '10:00',
        completed_at: '2026-12-01T16:00:00.000Z',
        is_recurring: true,
        service_type: 'Quarterly Pest Control',
        technician_name: 'Jordan Lee',
        first_name: 'Chris',
        last_name: 'Dale',
      },
      {
        id: 'visit-test',
        customer_id: INTERNAL_TEST_CUSTOMER_IDS[0],
        technician_id: 'tech-2',
        scheduled_date: '2026-12-01',
        window_start: '11:00',
        completed_at: '2026-12-01T17:00:00.000Z',
        is_recurring: true,
        service_type: 'Quarterly Pest Control',
        technician_name: 'Jordan Lee',
        first_name: 'Test',
        last_name: 'Account',
      },
    ];
    const history = [
      { id: 'visit-owner', customer_id: 'cust-1', technician_id: 'tech-1', scheduled_date: '2026-09-01', window_start: '09:00', completed_at: '2026-09-01T14:00:00.000Z' },
      ...candidates,
      { id: 'visit-prev-t2', customer_id: 'cust-2', technician_id: 'tech-2', scheduled_date: '2026-09-15', window_start: '09:00', completed_at: '2026-09-15T14:00:00.000Z' },
    ];

    const database = jest.fn((table) => {
      if (table === 'scheduled_services as s') return makeChain(candidates);
      if (table === 'scheduled_services') return makeChain(history);
      return makeChain([]);
    });

    const res = await runTechHandoffCheckin({ now, database });
    expect(res).toEqual({
      dateEt: '2026-12-01',
      scanned: 3,
      flagged: 1,
      skipped: 2,
    });

    expect(raiseAdminAlert).toHaveBeenCalledTimes(1);
    const [cat, spec, opts] = raiseAdminAlert.mock.calls[0];
    expect(cat).toBe(ALERT_CATEGORY);
    expect(spec.severity).toBe('needs-you');
    expect(spec.doneWhen).toBe(ALERT_DONE_WHEN);
    expect(spec.why).toContain('Pat S.');
    expect(spec.why).toContain('Jordan');
    expect(spec.why.length).toBeLessThanOrEqual(110);
    expect(opts.dedupeKey).toBe(`${DEDUPE_PREFIX}visit-new-1`);
    expect(opts.dedupeOpenOnly).toBe(false);
    expect(opts.detail).toContain('within 48 hours');

    raiseAdminAlert.mockResolvedValueOnce({ id: 'alert-suppressed', suppressed: true });
    const suppressedRes = await runTechHandoffCheckin({ now, database });
    expect(suppressedRes.flagged).toBe(0);
    expect(suppressedRes.skipped).toBe(3);
  });
});
