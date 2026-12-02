'use strict';

jest.mock('../services/admin-alert-compose', () => ({
  raiseAdminAlert: jest.fn(async (cat, spec, opts) => ({ id: 'alert-1', category: cat, spec, opts })),
}));

jest.mock('../services/last-visit-tech', () => ({
  lastVisitTechRelation: jest.fn(),
}));

const { raiseAdminAlert } = require('../services/admin-alert-compose');
const { lastVisitTechRelation } = require('../services/last-visit-tech');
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

  test('raises one deduped internal check-in alert only when a non-admin tech finishes their first recurring visit for that customer', async () => {
    const now = new Date('2026-12-01T23:15:00.000Z');
    const database = jest.fn(() => makeChain([
      {
        id: 'visit-new',
        customer_id: 'cust-1',
        technician_id: 'tech-2',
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
        is_recurring: true,
        service_type: 'Quarterly Pest Control',
        technician_name: 'Jordan Lee',
        first_name: 'Test',
        last_name: 'Account',
      },
    ]));

    lastVisitTechRelation
      .mockResolvedValueOnce({ isNewTechForCustomer: true, isFirstEver: false, priorTechName: 'Owner' })
      .mockResolvedValueOnce({ isNewTechForCustomer: false, isFirstEver: false, priorTechName: 'Jordan Lee' });

    const res = await runTechHandoffCheckin({ now, database });
    expect(res).toEqual({
      dateEt: '2026-12-01',
      scanned: 2,
      flagged: 1,
      skipped: 1,
    });

    expect(raiseAdminAlert).toHaveBeenCalledTimes(1);
    const [cat, spec, opts] = raiseAdminAlert.mock.calls[0];
    expect(cat).toBe(ALERT_CATEGORY);
    expect(spec.severity).toBe('fyi');
    expect(spec.doneWhen).toBe(ALERT_DONE_WHEN);
    expect(spec.why).toContain('Pat S.');
    expect(spec.why).toContain('Jordan');
    expect(spec.why.length).toBeLessThanOrEqual(110);
    expect(opts.dedupeKey).toBe(`${DEDUPE_PREFIX}visit-new`);
    expect(opts.dedupeOpenOnly).toBe(true);
    expect(opts.detail).toContain('within 48 hours');
  });
});
