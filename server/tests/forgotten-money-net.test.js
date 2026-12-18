'use strict';

jest.mock('../services/admin-alert-episodes', () => ({
  openAdminAlertKeys: jest.fn(async () => []),
  closeAdminAlertKeys: jest.fn(async () => 0),
}));

const episodes = require('../services/admin-alert-episodes');
const {
  getForgottenMoneySnapshot,
  runForgottenMoneyBell,
  KEY_PREFIX,
  _private,
} = require('../services/forgotten-money-net');

function makeBuilder(rows) {
  const chain = {
    leftJoin: () => chain,
    where: () => chain,
    whereNull: () => chain,
    whereNotNull: () => chain,
    whereIn: () => chain,
    whereRaw: () => chain,
    whereNotExists: () => chain,
    orderBy: () => chain,
    limit: () => chain,
    select: async () => rows,
  };
  return chain;
}

function makeFakeConn({ stuckRows = [], droppedRows = [], quoteCallRows = [], estimates = [], visits = [] } = {}) {
  let callLogIdx = 0;
  const conn = (table) => {
    const t = String(table);
    if (t.startsWith('scheduled_services as s')) return makeBuilder(stuckRows);
    if (t.startsWith('scheduled_services')) return makeBuilder(visits);
    if (t.startsWith('estimates')) return makeBuilder(estimates);
    if (t.startsWith('call_log')) {
      callLogIdx += 1;
      return makeBuilder(callLogIdx === 1 ? droppedRows : quoteCallRows);
    }
    return makeBuilder([]);
  };
  conn.raw = (sql) => sql;
  return conn;
}

describe('forgotten-money-net', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    episodes.openAdminAlertKeys.mockResolvedValue([]);
    episodes.closeAdminAlertKeys.mockResolvedValue(0);
  });

  test('category-aware quote check does not let a pest visit clear a lawn quote promise', () => {
    const call = {
      id: 'call-lawn-1',
      customer_id: 'cust-1',
      created_at: '2026-12-10T15:00:00Z',
      direction: 'inbound',
      duration_seconds: 120,
    };
    const callEndMs = _private.callEndMsOf(call);
    const askedLine = _private.askedLineOf({
      service_request: { primary_service_category: 'lawn_care', specific_service_name: null },
    });
    expect(askedLine).toBe('lawn');

    // Recurring pest visit created right after the call must NOT clear a lawn quote ask.
    const pestVisit = {
      id: 'v-pest',
      customer_id: 'cust-1',
      service_type: 'Quarterly Pest Control Service',
      status: 'confirmed',
      created_at: '2026-12-10T16:00:00Z',
    };
    expect(_private.visitCoversQuoteCall(pestVisit, call, callEndMs, askedLine)).toBe(false);

    // Matching lawn visit created after the call DOES clear it.
    const lawnVisit = {
      id: 'v-lawn',
      customer_id: 'cust-1',
      estimate_data: { service_type: 'Every 6 Weeks Lawn Care Service' },
      status: 'confirmed',
      created_at: '2026-12-10T16:00:00Z',
    };
    expect(_private.visitCoversQuoteCall(lawnVisit, call, callEndMs, askedLine)).toBe(true);
  });

  test('draft estimate does NOT clear a promised quote; delivered estimate after call end DOES clear it', () => {
    const call = {
      id: 'call-q1',
      customer_id: 'cust-2',
      created_at: '2026-12-10T15:00:00Z',
      direction: 'inbound',
      duration_seconds: 180,
    };
    const callEndMs = _private.callEndMsOf(call);

    const draft = {
      id: 'est-draft',
      customer_id: 'cust-2',
      status: 'draft',
      sent_at: null,
      estimate_data: { service_type: 'Every 6 Weeks Lawn Care Service' },
      created_at: '2026-12-10T15:30:00Z',
    };
    expect(_private.estimateCoversCall(draft, call, callEndMs, 'lawn')).toBe(false);

    const suppressed = {
      id: 'est-suppressed',
      customer_id: 'cust-2',
      status: 'sent',
      sent_at: '2026-12-10T16:00:00Z',
      estimate_data: { service_type: 'Every 6 Weeks Lawn Care Service', deliveryState: { firstDeliveredAt: null } },
      created_at: '2026-12-10T15:30:00Z',
    };
    expect(_private.estimateCoversCall(suppressed, call, callEndMs, 'lawn')).toBe(false);

    const sent = {
      id: 'est-sent',
      customer_id: 'cust-2',
      status: 'sent',
      sent_at: '2026-12-10T16:00:00Z',
      estimate_data: {
        service_type: 'Every 6 Weeks Lawn Care Service',
        deliveryState: { firstDeliveredAt: '2026-12-10T16:00:00Z' },
      },
      created_at: '2026-12-10T15:30:00Z',
    };
    expect(_private.estimateCoversCall(sent, call, callEndMs, 'lawn')).toBe(true);
  });

  test('getForgottenMoneySnapshot aggregates all three leaks, flags unsent drafts, and filters internal test contacts', async () => {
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
      droppedRows: [
        {
          id: 'call-drop-1',
          customer_id: null,
          created_at: '2026-12-17T18:00:00Z',
          direction: 'inbound',
          from_phone: '+19415550122',
          ai_extraction_enriched: {
            caller: { first_name: 'Casey', last_name: 'Morgan' },
            service_request: { specific_service_name: 'Rodent Inspection Service' },
            scheduling: { status: 'confirmed', confirmed_start_at: '2026-12-18T11:00:00-05:00' },
          },
        },
      ],
      quoteCallRows: [
        {
          id: 'call-quote-1',
          customer_id: 'cust-real-2',
          created_at: '2026-12-15T15:00:00Z',
          direction: 'inbound',
          duration_seconds: 90,
          from_phone: '+19415550133',
          first_name: 'Taylor',
          last_name: 'Brooks',
          ai_extraction_enriched: {
            service_request: { primary_service_category: 'lawn_care', quote_promised: true },
          },
        },
      ],
      estimates: [
        {
          id: 'est-draft-2',
          customer_id: 'cust-real-2',
          status: 'draft',
          sent_at: null,
          service_type: 'Lawn Care',
          created_at: '2026-12-15T16:00:00Z',
        },
      ],
      visits: [],
    });

    const snap = await getForgottenMoneySnapshot({ conn, now: new Date('2026-12-18T12:25:00Z') });
    expect(snap.asOfDateEt).toBe('2026-12-18');
    expect(snap.totalCount).toBe(3);
    expect(snap.summary).toEqual({
      stuckOnSiteCount: 1,
      stuckOnSiteUsd: 117,
      droppedBookingsCount: 1,
      forgottenQuotesCount: 1,
    });
    expect(snap.stuckOnSite[0].link).toBe('/admin/dispatch?tab=schedule&date=2026-12-11&appointment=visit-1');
    expect(snap.stuckOnSite[0].invoiceStatus).toBe('draft');
    expect(snap.droppedBookings[0].link).toBe('/admin/communications#tab=calls&call=call-drop-1');
    expect(snap.forgottenQuotes[0].hasDraftEstimate).toBe(true);
  });

  test('runForgottenMoneyBell stays quiet and closes prior open bells when snapshot is clean', async () => {
    episodes.openAdminAlertKeys.mockResolvedValue([`${KEY_PREFIX}2026-12-17`]);
    const alertFn = jest.fn();
    const res = await runForgottenMoneyBell({
      conn: makeFakeConn(),
      now: new Date('2026-12-18T12:25:00Z'),
      alertFn,
    });
    expect(res).toEqual({ total: 0, outcome: 'clean' });
    expect(alertFn).not.toHaveBeenCalled();
    expect(episodes.closeAdminAlertKeys).toHaveBeenCalledWith(
      expect.anything(),
      [`${KEY_PREFIX}2026-12-17`],
      'replaced',
      expect.objectContaining({ resolution: expect.stringContaining('Cleared') }),
    );
  });

  test('runForgottenMoneyBell raises one concise admin bell with short names only and closes yesterday bell', async () => {
    episodes.openAdminAlertKeys.mockResolvedValue([`${KEY_PREFIX}2026-12-17`, `${KEY_PREFIX}2026-12-18`]);
    const alertFn = jest.fn(async () => ({ id: 'notif-1', deduped: false }));
    const conn = makeFakeConn({
      stuckRows: [
        {
          id: 'visit-9',
          customer_id: 'cust-real-9',
          scheduled_date: '2026-12-16',
          service_type: 'Bi-Monthly Pest Control Service',
          estimated_price: '89.50',
          first_name: 'Morgan',
          last_name: 'Ellis',
          email: 'morgan@example.test',
          phone: '+19415550144',
          invoice_status: null,
        },
      ],
    });

    const res = await runForgottenMoneyBell({
      conn,
      now: new Date('2026-12-18T12:25:00Z'),
      alertFn,
    });
    expect(res.outcome).toBe('raised');
    expect(res.total).toBe(1);
    expect(alertFn).toHaveBeenCalledTimes(1);
    const [category, spec, opts] = alertFn.mock.calls[0];
    expect(category).toBe('billing');
    expect(spec.severity).toBe('needs-you');
    expect(spec.link).toBe('/admin/dispatch?tab=schedule');
    expect(opts.bell).toBe(true);
    expect(opts.dedupeKey).toBe(`${KEY_PREFIX}2026-12-18`);
    expect(opts.detail).toContain('Morgan E.');
    expect(opts.detail).not.toContain('Ellis');
    expect(opts.detail).not.toContain('5550144');
    expect(episodes.closeAdminAlertKeys).toHaveBeenCalledWith(
      conn,
      [`${KEY_PREFIX}2026-12-17`],
      'replaced',
      expect.any(Object),
    );
  });
});
