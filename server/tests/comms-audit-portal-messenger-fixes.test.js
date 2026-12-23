/**
 * Targeted regression tests for Communications Audit PR 5 (C2-26):
 * - C2-26: portal-late-rering live open status checks on ai_escalations & service_requests,
 *          admin-alert-relevance loadQuoteHandoffs anchored on bellEventAt,
 *          notification-service mergeRefreshMetadata clearing lateReRungAt on ringing refresh.
 */

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

describe('C2-26c: notification-service clears lateReRungAt on ringing refresh', () => {
  test('ringing refresh drops lateReRungAt while quiet refresh preserves it', () => {
    jest.resetModules();
    const { _private: { mergeRefreshMetadata } } = require('../services/notification-service');
    const existing = {
      dedupeKey: 'portal-chat-escalation:esc-1',
      customerId: 'cust-1',
      lateReRungAt: '2026-11-27T15:00:00.000Z',
      retired: { by: 'alert-relevance', reason: 'Answered', at: '2026-11-27T16:00:00.000Z' },
    };

    const rung = mergeRefreshMetadata(existing, { dedupeVersion: 'v2' }, true);
    expect(rung.lateReRungAt).toBeUndefined();
    expect(rung.retired).toBeUndefined();
    expect(rung.rungAt).toEqual(expect.any(String));
    expect(rung.dedupeVersion).toBe('v2');

    const quiet = mergeRefreshMetadata(existing, { dedupeVersion: 'v2' }, false);
    expect(quiet.lateReRungAt).toBe('2026-11-27T15:00:00.000Z');
  });
});

describe('C2-26a: portal-late-rering checks live open status on ai_escalations and service_requests', () => {
  const NOW = new Date('2026-11-02T20:00:00Z'); // 3 PM ET; 10 AM ET ask was due at 11 AM ET
  const ASK = new Date('2026-11-02T15:00:00Z');
  const ESC_OPEN = '11111111-1111-4111-8111-111111111111';
  const ESC_CLOSED = '22222222-2222-4222-8222-222222222222';
  const REQ_OPEN = '33333333-3333-4333-8333-333333333333';
  const REQ_CLOSED = '44444444-4444-4444-8444-444444444444';
  const CUST = '55555555-5555-4555-8555-555555555555';

  function setupReringMocks({ notificationRows, escalations = [], requests = [] }) {
    jest.resetModules();
    const updatedIds = [];
    const mockDb = jest.fn((table) => {
      const state = { table, verb: 'select', id: null };
      const chain = new Proxy({}, {
        get(_, prop) {
          if (prop === 'then') {
            return (res, rej) => {
              let result;
              if (state.verb === 'update') {
                updatedIds.push(state.id);
                result = 1;
              } else if (state.table === 'notifications') {
                result = notificationRows;
              } else if (state.table === 'ai_escalations') {
                result = escalations;
              } else if (state.table === 'service_requests') {
                result = requests;
              } else if (state.table === 'customers') {
                result = { first_name: 'Pat', last_name: 'Sample' };
              } else {
                result = [];
              }
              return Promise.resolve(result).then(res, rej);
            };
          }
          return (...args) => {
            if (prop === 'update' || prop === 'first') state.verb = prop;
            if (prop === 'where' && args[0] && typeof args[0] === 'object' && args[0].id) state.id = args[0].id;
            return chain;
          };
        },
      });
      return chain;
    });
    mockDb.raw = jest.fn((sql) => sql);
    mockDb.fn = { now: () => 'now()' };

    jest.doMock('../models/db', () => mockDb);
    jest.doMock('../services/notification-service', () => ({
      _private: { excludeActivityOnlyFromBell: (q) => q, DONE_CLEARED: {} },
      normalizeAdminText: ({ title, body, detail }) => ({ title, body, detail }),
      safeErrorSummary: (e) => e.message,
    }));
    jest.doMock('../services/admin-alert-relevance', () => ({
      classify: (row) => {
        if (row.metadata.triggerKey === 'bundle_quote_requested') return { key: 'portal_add_service_request' };
        if (row.metadata.doneWhen === 'request_answered') return { key: 'portal_request_answered' };
        return { key: 'portal_chat_answered' };
      },
      bellEventAt: (row) => new Date(row.created_at),
      parseMeta: (m) => (typeof m === 'string' ? JSON.parse(m) : m || {}),
      quoteAnswered: jest.fn(async () => false),
    }));
    jest.doMock('../services/admin-alert-contact-witnesses', () => ({
      loadContactBundles: jest.fn(async (items) => new Map(items.map((i) => [String(i.id), { anchor: ASK, textAt: null, backAt: null, inAt: null, replyAt: null }]))),
    }));
    jest.doMock('../services/portal-ask-push', () => ({
      pushPortalAsk: jest.fn(async () => ({})),
      customerShortName: jest.fn(async () => 'Pat S.'),
    }));

    return { rering: require('../services/portal-late-rering'), updatedIds };
  }

  test('skips closed ai_escalations and closed service_requests in 1-hour late re-ring while ringing open ones', async () => {
    const notificationRows = [
      { id: 'n-esc-open', category: 'alert', title: 'Chat', body: 'Open chat', metadata: { customerId: CUST, escalationId: ESC_OPEN, dedupeKey: `portal-chat-escalation:${ESC_OPEN}` }, created_at: ASK, created_at_token: ASK.toISOString() },
      { id: 'n-esc-closed', category: 'alert', title: 'Chat', body: 'Closed chat', metadata: { customerId: CUST, escalationId: ESC_CLOSED, dedupeKey: `portal-chat-escalation:${ESC_CLOSED}` }, created_at: ASK, created_at_token: ASK.toISOString() },
      { id: 'n-req-open', category: 'service', title: 'Req', body: 'Open req', metadata: { customerId: CUST, requestId: REQ_OPEN, doneWhen: 'request_answered' }, created_at: ASK, created_at_token: ASK.toISOString() },
      { id: 'n-req-closed', category: 'service', title: 'Req', body: 'Closed req', metadata: { customerId: CUST, requestId: REQ_CLOSED, doneWhen: 'request_answered' }, created_at: ASK, created_at_token: ASK.toISOString() },
    ];
    const { rering, updatedIds } = setupReringMocks({
      notificationRows,
      escalations: [
        { id: ESC_OPEN, status: 'pending' },
        { id: ESC_CLOSED, status: 'resolved' },
      ],
      requests: [
        { id: REQ_OPEN, status: 'new' },
        { id: REQ_CLOSED, status: 'resolved' },
      ],
    });

    const out = await rering.runPortalLateRering({ now: NOW });
    expect(out).toEqual({ skipped: false, due: 4, rung: 2 });
    expect(updatedIds).toEqual(['n-esc-open', 'n-req-open']);
  });

  test('skips closed service_requests in 2-business-day owed-estimate re-ring', async () => {
    const THREE_DAYS_AGO = new Date('2026-10-30T15:00:00Z');
    const notificationRows = [
      { id: 'n-est-open', category: 'estimate', title: 'Add svc', body: 'Open add-svc', metadata: { customerId: CUST, requestId: REQ_OPEN, triggerKey: 'bundle_quote_requested' }, created_at: THREE_DAYS_AGO, created_at_token: THREE_DAYS_AGO.toISOString() },
      { id: 'n-est-closed', category: 'estimate', title: 'Add svc', body: 'Closed add-svc', metadata: { customerId: CUST, requestId: REQ_CLOSED, triggerKey: 'bundle_quote_requested' }, created_at: THREE_DAYS_AGO, created_at_token: THREE_DAYS_AGO.toISOString() },
    ];
    const { rering, updatedIds } = setupReringMocks({
      notificationRows,
      requests: [
        { id: REQ_OPEN, status: 'new' },
        { id: REQ_CLOSED, status: 'cancelled' },
      ],
    });

    const out = await rering.runPortalEstimateRering({ now: NOW });
    expect(out).toEqual({ skipped: false, due: 2, rung: 1 });
    expect(updatedIds).toEqual(['n-est-open']);
  });
});

describe('C2-26b: admin-alert-relevance loadQuoteHandoffs anchors on bellEventAt (rungAt)', () => {
  test('uses rungAt when bell was refreshed so an older estimate cannot close a freshly re-rung add-service chat', async () => {
    jest.resetModules();
    jest.dontMock('../services/admin-alert-relevance');
    const seenBoundaries = [];
    jest.doMock('../services/call-commitments', () => ({
      handedOffWithin: jest.fn((query, bellAt) => {
        seenBoundaries.push(bellAt);
        return query;
      }),
      whereEstimateCustomerOwnership: jest.fn((query) => query),
    }));
    const mockConn = jest.fn(() => ({
      first: jest.fn(async () => ({ id: 'est-1' })),
    }));
    jest.doMock('../models/db', () => mockConn);

    const { loadSubjects } = require('../services/admin-alert-relevance');
    const createdAt = new Date('2026-11-01T15:00:00.000Z');
    const rungAt = '2026-11-02T18:00:00.000Z';
    const row = {
      id: 'bell-1',
      category: 'alert',
      created_at: createdAt,
      metadata: {
        dedupeKey: 'portal-chat-escalation:11111111-1111-4111-8111-111111111111',
        topic: 'add_service',
        customerId: '55555555-5555-4555-8555-555555555555',
        askedAt: createdAt.toISOString(),
        rungAt,
      },
    };
    const data = await loadSubjects([row], mockConn);
    expect(seenBoundaries).toHaveLength(1);
    expect(seenBoundaries[0].toISOString()).toBe(rungAt);
    expect(data.quoteHandedOff.has('bell-1')).toBe(true);
  });
});
