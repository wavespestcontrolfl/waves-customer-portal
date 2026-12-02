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
      { id: 'visit-owner', customer_id: 'cust-1', technician_id: 'tech-1', scheduled_date: '2026-09-01', window_start: '09:00', completed_at: '2026-09-01T14:00:00.000Z', is_recurring: true },
      ...candidates,
      { id: 'visit-prev-t2', customer_id: 'cust-2', technician_id: 'tech-2', scheduled_date: '2026-09-15', window_start: '09:00', completed_at: '2026-09-15T14:00:00.000Z', is_recurring: true },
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
    expect(spec.why).toBe('Customer finished their first recurring visit with a new technician.');
    expect(spec.why.length).toBeLessThanOrEqual(110);
    expect(opts.dedupeKey).toBe(`${DEDUPE_PREFIX}visit-new-1`);
    expect(opts.dedupeOpenOnly).toBe(false);
    expect(opts.detail).toContain('Pat S.');
    expect(opts.detail).toContain('Jordan');
    expect(opts.detail).toContain('within 48 hours');

    raiseAdminAlert.mockResolvedValueOnce({ id: 'alert-suppressed', suppressed: true });
    const suppressedRes = await runTechHandoffCheckin({ now, database });
    expect(suppressedRes.flagged).toBe(0);
    expect(suppressedRes.skipped).toBe(3);
  });

  test('includes legacy null-flag series children while excluding callbacks, follow-ups, and boosters', async () => {
    const now = new Date('2026-12-01T23:15:00.000Z');
    const candidates = [
      // Legacy recurring child with is_recurring: null and recurring_parent_id -> MUST trigger check-in!
      {
        id: 'visit-legacy-child',
        customer_id: 'cust-legacy',
        technician_id: 'tech-2',
        scheduled_date: '2026-12-01',
        window_start: '09:00',
        completed_at: '2026-12-01T15:00:00.000Z',
        is_recurring: null,
        recurring_parent_id: 'root-legacy',
        is_callback: false,
        followup_included: false,
        service_type: 'Quarterly Pest Control',
        technician_name: 'Jordan Lee',
        first_name: 'Legacy',
        last_name: 'Member',
      },
      // Free callback, included follow-up, and explicit booster -> MUST NOT trigger!
      {
        id: 'visit-callback',
        customer_id: 'cust-cb',
        technician_id: 'tech-2',
        scheduled_date: '2026-12-01',
        window_start: '10:00',
        completed_at: '2026-12-01T16:00:00.000Z',
        is_recurring: true,
        recurring_parent_id: 'root-cb',
        is_callback: true,
        followup_included: false,
        service_type: 'Pest Re-Service',
        technician_name: 'Jordan Lee',
        first_name: 'Callback',
        last_name: 'Only',
      },
      {
        id: 'visit-followup',
        customer_id: 'cust-fu',
        technician_id: 'tech-2',
        scheduled_date: '2026-12-01',
        window_start: '11:00',
        completed_at: '2026-12-01T17:00:00.000Z',
        is_recurring: null,
        recurring_parent_id: 'root-fu',
        is_callback: false,
        followup_included: true,
        service_type: 'Included Follow-Up',
        technician_name: 'Jordan Lee',
        first_name: 'Follow',
        last_name: 'Up',
      },
      {
        id: 'visit-booster',
        customer_id: 'cust-boost',
        technician_id: 'tech-2',
        scheduled_date: '2026-12-01',
        window_start: '12:00',
        completed_at: '2026-12-01T18:00:00.000Z',
        is_recurring: false,
        recurring_parent_id: 'root-boost',
        is_callback: false,
        followup_included: false,
        service_type: 'Booster Treatment',
        technician_name: 'Jordan Lee',
        first_name: 'Boost',
        last_name: 'Extra',
      },
    ];
    const history = [
      { id: 'prior-1', customer_id: 'cust-legacy', technician_id: 'tech-1', scheduled_date: '2026-09-01', window_start: '09:00', completed_at: '2026-09-01T14:00:00.000Z' },
      { id: 'prior-2', customer_id: 'cust-cb', technician_id: 'tech-1', scheduled_date: '2026-09-01', window_start: '09:00', completed_at: '2026-09-01T14:00:00.000Z' },
      { id: 'prior-3', customer_id: 'cust-fu', technician_id: 'tech-1', scheduled_date: '2026-09-01', window_start: '09:00', completed_at: '2026-09-01T14:00:00.000Z' },
      { id: 'prior-4', customer_id: 'cust-boost', technician_id: 'tech-1', scheduled_date: '2026-09-01', window_start: '09:00', completed_at: '2026-09-01T14:00:00.000Z' },
    ];

    const database = jest.fn((table) => {
      if (table === 'scheduled_services as s') return makeChain(candidates);
      if (table === 'scheduled_services') return makeChain(history);
      return makeChain([]);
    });

    const res = await runTechHandoffCheckin({ now, database });
    expect(res).toEqual({
      dateEt: '2026-12-01',
      scanned: 1,
      flagged: 1,
      skipped: 0,
    });
    expect(raiseAdminAlert).toHaveBeenCalledTimes(1);
    expect(raiseAdminAlert.mock.calls[0][2].dedupeKey).toBe(`${DEDUPE_PREFIX}visit-legacy-child`);
  });

  test('ignores prior callback/assessment history with incoming tech and keeps summary under 110 chars for long names', async () => {
    const now = new Date('2026-12-01T23:15:00.000Z');
    const candidates = [
      {
        id: 'visit-first-recurring',
        customer_id: 'cust-long',
        technician_id: 'tech-2',
        scheduled_date: '2026-12-01',
        window_start: '09:00',
        completed_at: '2026-12-01T15:00:00.000Z',
        is_recurring: true,
        recurring_parent_id: 'root-long',
        is_callback: false,
        followup_included: false,
        service_type: 'Quarterly Pest Control',
        technician_name: 'Bartholomew-Alexandersson-Longname The Third',
        first_name: 'Alexandria-Hyphenated-Extremely-Long-Customer-First-Name',
        last_name: 'Montgomery-Wolfeschlegelsteinhausenbergerdorff',
      },
    ];
    const history = [
      // Prior completed recurring visit with original admin tech
      { id: 'prior-orig', customer_id: 'cust-long', technician_id: 'tech-1', scheduled_date: '2026-09-01', window_start: '09:00', completed_at: '2026-09-01T14:00:00.000Z', is_recurring: true },
      // Prior callback with incoming tech-2 must NOT suppress check-in for tech-2's first recurring visit!
      { id: 'prior-cb', customer_id: 'cust-long', technician_id: 'tech-2', scheduled_date: '2026-10-01', window_start: '09:00', completed_at: '2026-10-01T14:00:00.000Z', is_recurring: true, is_callback: true },
      // Prior free one-time assessment with incoming tech-2 must NOT suppress check-in either!
      { id: 'prior-assess', customer_id: 'cust-long', technician_id: 'tech-2', scheduled_date: '2026-10-15', window_start: '09:00', completed_at: '2026-10-15T14:00:00.000Z', is_recurring: false },
    ];

    const database = jest.fn((table) => {
      if (table === 'scheduled_services as s') return makeChain(candidates);
      if (table === 'scheduled_services') return makeChain(history);
      return makeChain([]);
    });

    const res = await runTechHandoffCheckin({ now, database });
    expect(res).toMatchObject({ scanned: 1, flagged: 1, skipped: 0 });
    expect(raiseAdminAlert).toHaveBeenCalledTimes(1);
    const [, spec] = raiseAdminAlert.mock.calls[0];
    expect(spec.why.length).toBeLessThanOrEqual(110);
  });

  test('skips handoff check-in when the incoming technician performed the initial assessment and customer saw no other tech', async () => {
    const now = new Date('2026-12-01T23:15:00.000Z');
    const candidates = [
      {
        id: 'visit-recurring-same-tech',
        customer_id: 'cust-same-all-along',
        technician_id: 'tech-2',
        scheduled_date: '2026-12-01',
        window_start: '10:00',
        completed_at: '2026-12-01T16:00:00.000Z',
        is_recurring: true,
        recurring_parent_id: 'root-same',
        is_callback: false,
        followup_included: false,
        service_type: 'Quarterly Pest Control',
        technician_name: 'Jordan Lee',
        first_name: 'Same',
        last_name: 'Tech',
      },
    ];
    const history = [
      // Initial free assessment was also completed by tech-2; customer never saw any other tech -> NOT a handoff!
      { id: 'prior-assess-t2', customer_id: 'cust-same-all-along', technician_id: 'tech-2', scheduled_date: '2026-11-15', window_start: '09:00', completed_at: '2026-11-15T14:00:00.000Z', is_recurring: false },
    ];

    const database = jest.fn((table) => {
      if (table === 'scheduled_services as s') return makeChain(candidates);
      if (table === 'scheduled_services') return makeChain(history);
      return makeChain([]);
    });

    const res = await runTechHandoffCheckin({ now, database });
    expect(res).toMatchObject({ scanned: 1, flagged: 0, skipped: 1 });
    expect(raiseAdminAlert).not.toHaveBeenCalled();
  });
});
