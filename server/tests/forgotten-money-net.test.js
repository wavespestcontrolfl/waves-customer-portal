'use strict';

jest.mock('../services/admin-alert-episodes', () => ({
  openAdminAlertKeys: jest.fn(async () => []),
  closeAdminAlertKeys: jest.fn(async () => 0),
}));

jest.mock('../services/call-commitments', () => ({
  listOpenCommitments: jest.fn(async () => []),
  pagerRows: jest.fn((rows) => rows.filter((r) => !r.quiet_call)),
}));

jest.mock('../services/promised-estimate-watcher', () => ({
  _private: {
    loadUnkeptPromises: jest.fn(async () => []),
  },
}));

const prevCommitmentsGate = process.env.GATE_CALL_COMMITMENTS;
process.env.GATE_CALL_COMMITMENTS = 'true';

const episodes = require('../services/admin-alert-episodes');
const { listOpenCommitments } = require('../services/call-commitments');
const { _private: { loadUnkeptPromises } } = require('../services/promised-estimate-watcher');
const { composeAdminAlert } = require('../services/admin-alert-compose');
const { getForgottenMoneySnapshot, runForgottenMoneyBell, _private } = require('../services/forgotten-money-net');

function makeChain(rows) {
  const q = {
    leftJoin: jest.fn(() => q),
    where: jest.fn(() => q),
    whereIn: jest.fn(() => q),
    whereNull: jest.fn(() => q),
    whereNotNull: jest.fn(() => q),
    whereRaw: jest.fn(() => q),
    whereNotExists: jest.fn(() => q),
    orWhere: jest.fn(() => q),
    orWhereRaw: jest.fn(() => q),
    orderBy: jest.fn(() => q),
    select: jest.fn(() => Promise.resolve(rows)),
    then: (res, rej) => Promise.resolve(rows).then(res, rej),
  };
  return q;
}

function makeFakeConn({
  stuckRows = [],
  droppedCalls = [],
  bookedRows = [],
  customers = [],
  triageRows = [],
  draftEstimates = [],
  notifications = [],
} = {}) {
  const conn = (table) => {
    if (table === 'scheduled_services as s') return makeChain(stuckRows);
    if (table === 'scheduled_services') return makeChain(bookedRows);
    if (table === 'call_log') return makeChain(droppedCalls);
    if (table === 'customers') return makeChain(customers);
    if (table === 'triage_items') return makeChain(triageRows);
    if (table === 'estimates') return makeChain(draftEstimates);
    if (table === 'notifications') return makeChain(notifications);
    return makeChain([]);
  };
  conn.raw = (sql) => sql;
  return conn;
}

describe('forgotten-money-net', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    listOpenCommitments.mockResolvedValue([]);
    loadUnkeptPromises.mockResolvedValue([]);
  });

  afterAll(() => {
    if (prevCommitmentsGate === undefined) delete process.env.GATE_CALL_COMMITMENTS;
    else process.env.GATE_CALL_COMMITMENTS = prevCommitmentsGate;
  });

  test('aggregates unclosed on-site visits, dropped bookings via watchdog rules, and open/legacy quotes while filtering dismissed & test rows', async () => {
    const now = new Date('2026-12-18T14:00:00Z');
    const conn = makeFakeConn({
      stuckRows: [
        {
          id: 'visit-1',
          customer_id: 'cust-real-1',
          scheduled_date: '2026-12-11',
          service_type: 'Quarterly Pest Control Service',
          estimated_price: '117.00',
          first_name: 'Jordan',
          last_name: 'Rivera',
          email: 'jordan@example.test',
          phone: '+19415550111',
          invoice_status: 'draft',
        },
        {
          id: 'visit-test',
          customer_id: '3274944a-f509-413c-9dee-a8b0cdb16493', // internal demo account
          scheduled_date: '2026-12-12',
          service_type: 'Waves Assessment',
          estimated_price: '99.00',
          first_name: 'Demo',
          last_name: 'User',
          email: 'appreview+demo@wavespestcontrol.com',
          phone: '+19415550199',
          invoice_status: null,
        },
      ],
      droppedCalls: [
        {
          id: 'call-drop-1',
          twilio_call_sid: 'CA-drop-1',
          customer_id: 'cust-drop-1',
          created_at: '2026-12-16T15:00:00Z',
          direction: 'inbound',
          from_phone: '+19415550122',
          processing_status: 'completed',
          held_visit_dismissed_at: null,
          ai_extraction_enriched: {
            caller: { first_name: 'Morgan', last_name: 'Taylor' },
            service_request: { primary_service_category: 'pest_general', specific_service_name: 'Rodent Exclusion' },
            scheduling: { status: 'confirmed', confirmed_start_at: '2026-12-19T14:00:00-05:00' },
          },
          first_name: 'Morgan',
          last_name: 'Taylor',
          email: 'morgan@example.test',
          phone: '+19415550122',
        },
        {
          id: 'call-dismissed-on-dispatch',
          twilio_call_sid: 'CA-dismissed',
          customer_id: 'cust-drop-2',
          created_at: '2026-12-16T15:00:00Z',
          direction: 'inbound',
          from_phone: '+19415550123',
          processing_status: 'completed',
          held_visit_dismissed_at: '2026-12-16T16:00:00Z',
          ai_extraction_enriched: {
            caller: { first_name: 'Avery', last_name: 'Brooks' },
            service_request: { primary_service_category: 'pest_general' },
            scheduling: { status: 'confirmed', confirmed_start_at: '2026-12-19T15:00:00-05:00' },
          },
          first_name: 'Avery',
          last_name: 'Brooks',
        },
      ],
      bookedRows: [
        // Unrelated service on another date must NOT hide call-drop-1!
        {
          id: 'visit-unrelated',
          customer_id: 'cust-drop-1',
          status: 'scheduled',
          service_type: 'Every 6 Weeks Lawn Care Service',
          sched_date: '2026-12-28',
          window_start: '09:00',
          created_at: '2026-12-16T15:05:00Z',
          source_call_log_id: null,
          notes: '',
          internal_notes: '',
        },
      ],
      draftEstimates: [
        // Created AFTER call-q-owed (2026-12-14T15:00Z) for matching lawn service — matches
        {
          id: 'est-after',
          customer_id: 'cust-q1',
          created_at: '2026-12-14T16:00:00Z',
          service_interest: 'Every 6 Weeks Lawn Care',
          estimate_data: {},
        },
        // Created BEFORE call — must NOT falsely mark a later call as having a draft
        { id: 'est-before', customer_id: 'cust-q9', created_at: '2026-12-10T10:00:00Z', estimate_data: {} },
      ],
    });

    listOpenCommitments.mockResolvedValue([
      {
        id: 'cc-1',
        call_log_id: 'call-q-owed',
        customer_id: 'cust-q1',
        call_started_at: '2026-12-14T15:00:00Z',
        direction: 'inbound',
        from_phone: '+19415550133',
        customer_first_name: 'Casey',
        customer_last_name: 'Hernandez',
        description: 'Lawn Care Estimate',
        overdue: true,
        quiet_call: false,
        snoozed_until: null,
      },
      {
        // Overdue relay estimate under 24h old — must NOT appear under >24h quotes
        id: 'cc-under-24h',
        call_log_id: 'call-q-under-24h',
        customer_id: 'cust-q3',
        call_started_at: '2026-12-18T10:00:00Z',
        direction: 'inbound',
        from_phone: '+19415550135',
        customer_first_name: 'Robin',
        customer_last_name: 'Recent',
        description: 'Pest Quote',
        overdue: true,
        quiet_call: false,
        snoozed_until: null,
      },
      {
        // Future deadline / not yet overdue — must NOT surface yet
        id: 'cc-recent',
        call_log_id: 'call-q-recent',
        customer_id: 'cust-q2',
        call_started_at: '2026-12-15T10:00:00Z',
        direction: 'inbound',
        from_phone: '+19415550134',
        customer_first_name: 'Taylor',
        customer_last_name: 'Fresh',
        description: 'Pest Quote',
        overdue: false,
        quiet_call: false,
        snoozed_until: null,
      },
    ]);

    loadUnkeptPromises.mockResolvedValue([
      {
        id: 'call-q-legacy',
        created_at: '2026-12-13T15:00:00Z',
        customer_id: null,
        from_phone: '+19415550144',
        customer_name: 'Riley Parker',
      },
      {
        // Duplicate of cc-1 — deduplicated
        id: 'call-q-owed',
        created_at: '2026-12-14T15:00:00Z',
        customer_id: 'cust-q1',
        from_phone: '+19415550133',
        customer_name: 'Casey Hernandez',
      },
    ]);

    const snap = await getForgottenMoneySnapshot({ conn, now });

    expect(snap.asOfDateEt).toBe('2026-12-18');
    expect(snap.totalCount).toBe(4);
    expect(snap.summary).toEqual({
      stuckOnSiteCount: 1,
      stuckOnSiteUsd: 117,
      droppedBookingsCount: 1,
      forgottenQuotesCount: 2,
    });
    expect(snap.stuckOnSite[0]).toMatchObject({
      id: 'visit-1',
      customerName: 'Jordan Rivera',
      shortName: 'Jordan R.',
      estimatedPrice: 117,
      invoiceStatus: 'draft',
      link: '/admin/dispatch?tab=schedule&date=2026-12-11&appointment=visit-1',
    });
    expect(snap.droppedBookings).toHaveLength(1);
    expect(snap.droppedBookings[0]).toMatchObject({
      callLogId: 'call-drop-1',
      callerName: 'Morgan Taylor',
      serviceName: 'Rodent Exclusion',
    });
    expect(snap.forgottenQuotes.map((q) => q.callLogId)).toEqual(['call-q-owed', 'call-q-legacy']);
    expect(snap.forgottenQuotes[0].hasDraftEstimate).toBe(true);
    expect(snap.forgottenQuotes[1].hasDraftEstimate).toBe(false);

    // Offset pagination slices cleanly while keeping full totalCount
    const page2 = await getForgottenMoneySnapshot({ conn, now, limit: 1, offset: 1 });
    expect(page2.summary.forgottenQuotesCount).toBe(2);
    expect(page2.forgottenQuotes.map((q) => q.callLogId)).toEqual(['call-q-legacy']);
    expect(page2.offset).toBe(1);
    expect(page2.limit).toBe(1);
  });

  test('buildDailyBellSpec passes real composeAdminAlert validation and links directly to Schedule tab + ET date', () => {
    const { spec } = _private.buildDailyBellSpec({
      asOfDateEt: '2026-12-18',
      totalCount: 46,
      summary: { stuckOnSiteCount: 41, stuckOnSiteUsd: 3756.35, droppedBookingsCount: 0, forgottenQuotesCount: 5 },
      stuckOnSite: [],
      droppedBookings: [],
      forgottenQuotes: [],
    });
    expect(spec.link).toBe('/admin/dispatch?tab=schedule&date=2026-12-18');
    expect(() => composeAdminAlert(spec)).not.toThrow();
    const composed = composeAdminAlert(spec);
    expect(composed.headline).toBe('Schedule — review 46 open items on Schedule');
  });

  test('draftMatchesQuoteItem ignores drafts created before the call or for a conflicting service line', () => {
    const item = { callLogId: 'call-1', customerId: 'cust-1', callAt: '2026-12-14T15:00:00Z', askedLines: ['lawn'] };
    expect(_private.draftMatchesQuoteItem({
      customer_id: 'cust-1', created_at: '2026-12-14T14:00:00Z', estimate_data: {},
    }, item)).toBe(false);
    expect(_private.draftMatchesQuoteItem({
      customer_id: 'cust-1', created_at: '2026-12-14T16:00:00Z', service_interest: 'Quarterly Pest Control', estimate_data: {},
    }, item)).toBe(false);
    expect(_private.draftMatchesQuoteItem({
      customer_id: 'cust-1', created_at: '2026-12-14T16:00:00Z', service_interest: 'Every 6 Weeks Lawn Care', estimate_data: {},
    }, item)).toBe(true);
  });

  test('runForgottenMoneyBell stays quiet when clean and closes prior standing rows', async () => {
    episodes.openAdminAlertKeys.mockResolvedValue(['forgotten-money-daily:2026-12-17']);
    episodes.closeAdminAlertKeys.mockResolvedValue(1);
    const raise = jest.fn();

    const res = await runForgottenMoneyBell({ conn: makeFakeConn(), now: new Date('2026-12-18T12:25:00Z'), raise });

    expect(res).toMatchObject({ dateEt: '2026-12-18', total: 0, outcome: 'clean', closed: 1 });
    expect(raise).not.toHaveBeenCalled();
    expect(episodes.closeAdminAlertKeys).toHaveBeenCalledWith(
      expect.any(Function),
      ['forgotten-money-daily:2026-12-17'],
      'cleared',
      expect.objectContaining({ resolution: expect.stringContaining('Cleared') }),
    );
  });

  test('runForgottenMoneyBell raises ONE daily admin bell with ET date dedupe key and replaces yesterday', async () => {
    episodes.openAdminAlertKeys.mockResolvedValue(['forgotten-money-daily:2026-12-17']);
    episodes.closeAdminAlertKeys.mockResolvedValue(1);
    const raise = jest.fn(async (_cat, spec) => {
      composeAdminAlert(spec);
      return { id: 77, deduped: false };
    });
    const conn = makeFakeConn({
      stuckRows: [{
        id: 'visit-9',
        customer_id: 'cust-9',
        scheduled_date: '2026-12-15',
        service_type: 'Bi-Monthly Pest Control',
        estimated_price: '84.74',
        first_name: 'Sam',
        last_name: 'Patel',
        email: 'sam@example.test',
        phone: '+19415550144',
        invoice_status: null,
      }],
    });

    const res = await runForgottenMoneyBell({ conn, now: new Date('2026-12-18T12:25:00Z'), raise });

    expect(res).toMatchObject({ dateEt: '2026-12-18', total: 1, outcome: 'raised', closed: 1 });
    expect(raise).toHaveBeenCalledWith(
      'billing',
      expect.objectContaining({
        area: 'Schedule',
        severity: 'needs-you',
        link: '/admin/dispatch?tab=schedule&date=2026-12-18',
      }),
      expect.objectContaining({
        dedupeKey: 'forgotten-money-daily:2026-12-18',
        bell: true,
        detail: expect.stringContaining('Sam P.'),
      }),
    );
  });

  test('runForgottenMoneyBell preserves prior alerts when the replacement bell is suppressed', async () => {
    episodes.openAdminAlertKeys.mockResolvedValue(['forgotten-money-daily:2026-12-17']);
    const raise = jest.fn(async () => ({ suppressed: true, reason: 'policy' }));
    const conn = makeFakeConn({
      stuckRows: [{
        id: 'visit-9',
        customer_id: 'cust-9',
        scheduled_date: '2026-12-15',
        service_type: 'Bi-Monthly Pest Control',
        estimated_price: '84.74',
        first_name: 'Sam',
        last_name: 'Patel',
      }],
    });

    const res = await runForgottenMoneyBell({ conn, now: new Date('2026-12-18T12:25:00Z'), raise });

    expect(res).toMatchObject({ dateEt: '2026-12-18', total: 1, outcome: 'silenced', closed: 0 });
    expect(episodes.closeAdminAlertKeys).not.toHaveBeenCalled();
  });
});
