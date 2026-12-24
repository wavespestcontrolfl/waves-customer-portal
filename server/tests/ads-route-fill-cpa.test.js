/**
 * 90-day first-touch CPA guard tests (server/services/ads/route-fill-cpa.js):
 * exact -89d inclusive window, validated non-future cpa_guard_reset_at, cross-campaign first-touch ownership,
 * bridged phone-call winners (lead / call.customer_id / source_call_log_id), existing-customer & pre-lead debt exclusion,
 * integer-cent boundary ($800.01 / 2), $500 zero-win early warning validated by REAL composeAdminAlert,
 * recurringWonCustomers via isMembershipCustomerRow, and persistent CPA latching.
 */
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
const mockNotifyAdmin = jest.fn(async () => ({ id: 'notif-1' }));
jest.mock('../services/notification-service', () => ({ notifyAdmin: mockNotifyAdmin }));

const routeFillCpa = require('../services/ads/route-fill-cpa');

const NOW = new Date('2026-12-20T15:00:00Z'); // 10:00 AM ET Sunday Dec 20, 2026
const PEST = {
  id: 'c-pest',
  campaign_name: 'Waves Fill - Pest (route)',
  platform: 'google_ads',
  platform_campaign_id: '24535212382',
  metadata: { route_line: 'pest' },
};
const LAWN = {
  id: 'c-lawn',
  campaign_name: 'Waves Fill - Lawn (route)',
  platform: 'google_ads',
  platform_campaign_id: '24535212391',
  metadata: { route_line: 'lawn' },
};

function makeConn({
  campaigns = [PEST, LAWN],
  spendRows = [],
  attrRows = [],
  allAttrRows = null,
  claimedAttrRows = [],
  bridgedCallRows = [],
  leadRows = [],
  customerRows = [],
  invoiceRows = [],
  visitRows = [],
  callVisitRows = [],
  settings = {},
} = {}) {
  const store = { ...settings };
  const state = { spendDates: [] };
  const conn = (table) => {
    if (table === 'ad_campaigns') {
      let nameFilter = null;
      const b = {
        where: () => b,
        whereRaw: (_sql, args) => { nameFilter = args?.[0] || null; return b; },
        select: () => Promise.resolve(campaigns.filter((c) => !nameFilter || c.campaign_name.toLowerCase() === nameFilter.toLowerCase())),
      };
      return b;
    }
    if (table === 'ad_performance_daily') {
      const b = {
        where: (col, op, val) => { if (col === 'date') state.spendDates.push([op, val]); return b; },
        select: () => Promise.resolve(spendRows),
      };
      return b;
    }
    if (table === 'ad_service_attribution') {
      let mode = 'campaign';
      let cols = [];
      const b = {
        where: () => b,
        whereIn: (col) => { if (col === 'lead_id') mode = 'byLead'; else if (col === 'customer_id') mode = 'byCust'; return b; },
        select: (...c) => {
          cols = c;
          if (mode === 'byLead' && cols.length === 1 && cols[0] === 'lead_id') return Promise.resolve(claimedAttrRows);
          if (mode === 'byLead' || mode === 'byCust') return Promise.resolve(allAttrRows || attrRows);
          return Promise.resolve(attrRows);
        },
      };
      return b;
    }
    if (table === 'call_log') {
      const b = { modify: () => b, where: () => b, whereNotNull: () => b, whereRaw: () => b, select: () => Promise.resolve(bridgedCallRows) };
      return b;
    }
    if (table === 'leads') {
      const b = { whereIn: () => b, select: () => Promise.resolve(leadRows) };
      return b;
    }
    if (table === 'customers') {
      const b = { whereIn: () => b, select: () => Promise.resolve(customerRows) };
      return b;
    }
    if (table === 'invoices') {
      const b = { whereIn: () => b, where: () => b, whereNull: () => b, select: () => Promise.resolve(invoiceRows) };
      return b;
    }
    if (table === 'scheduled_services') {
      let byCall = false;
      const b = {
        whereIn: (col) => { if (col === 'source_call_log_id') byCall = true; return b; },
        where: () => b, whereNull: () => b, whereNot: () => b, orWhere: () => b, orWhereNotIn: () => b, whereRaw: () => b, modify: () => b,
        select: () => Promise.resolve(byCall ? callVisitRows : visitRows),
      };
      return b;
    }
    if (table === 'system_settings') {
      return {
        where: ({ key }) => ({ first: () => Promise.resolve(key in store ? { key, value: store[key] } : null) }),
        insert: (row) => ({ onConflict: () => ({ merge: () => { store[row.key] = row.value; return Promise.resolve(); } }) }),
      };
    }
    throw new Error(`Unexpected table ${table}`);
  };
  return { conn, store, state };
}

beforeEach(() => {
  jest.clearAllMocks();
  delete process.env.GATE_VISIT_HOLD;
  routeFillCpa._clearPendingLatches();
});

describe('route-fill-cpa 90-day window & reset date validation', () => {
  test('uses exact 90-day inclusive window (-89 days) and honors valid non-future cpa_guard_reset_at while rejecting future dates', async () => {
    const base = makeConn({ spendRows: [{ cost: '100' }] });
    const r1 = await routeFillCpa.evaluateCpaGuard(base.conn, PEST, { now: NOW });
    expect(r1.sinceDay).toBe('2026-09-22'); // 90 inclusive days: Sep 22 .. Dec 20
    expect(base.state.spendDates).toEqual([['>=', '2026-09-22'], ['<=', '2026-12-20']]);

    const resetCamp = { ...PEST, metadata: { route_line: 'pest', cpa_guard_reset_at: '2026-12-01' } };
    const r2 = await routeFillCpa.evaluateCpaGuard(makeConn({ spendRows: [{ cost: '100' }] }).conn, resetCamp, { now: NOW });
    expect(r2.sinceDay).toBe('2026-12-01');

    // Future or impossible calendar reset dates are ignored so they can never disable or break the CPA guard!
    const futureCamp = { ...PEST, metadata: { route_line: 'pest', cpa_guard_reset_at: '2027-01-15' } };
    const r3 = await routeFillCpa.evaluateCpaGuard(makeConn({ spendRows: [{ cost: '100' }] }).conn, futureCamp, { now: NOW });
    expect(r3.sinceDay).toBe('2026-09-22');

    const bogusCamp = { ...PEST, metadata: { route_line: 'pest', cpa_guard_reset_at: '2026-11-31' } };
    const r4 = await routeFillCpa.evaluateCpaGuard(makeConn({ spendRows: [{ cost: '100' }] }).conn, bogusCamp, { now: NOW });
    expect(r4.sinceDay).toBe('2026-09-22');
  });
});

describe('route-fill-cpa cross-campaign first-touch, bridged winners, and existing-customer exclusion', () => {
  test('one customer who clicked Pest first and Lawn second credits ONLY Pest (cannot rescue Lawn)', async () => {
    const sharedAttr = [
      { id: 'a-1', campaign_id: 'c-pest', customer_id: 'cust-1', lead_id: null, lead_date: '2026-12-05', created_at: '2026-12-05T14:00:00Z' },
      { id: 'a-2', campaign_id: 'c-lawn', customer_id: 'cust-1', lead_id: null, lead_date: '2026-12-06', created_at: '2026-12-06T14:00:00Z' },
    ];
    const cust = [{ id: 'cust-1', first_name: 'Ana', last_name: 'Buyer', phone: '+19415550101', email: 'a@example.com', waveguard_tier: 'complete', created_at: '2026-12-05T14:00:00Z' }];
    const inv = [{ customer_id: 'cust-1', paid_at: '2026-12-07T14:00:00Z', created_at: '2026-12-07T14:00:00Z' }];

    const pestRes = await routeFillCpa.evaluateCpaGuard(makeConn({
      spendRows: [{ cost: '400' }], attrRows: [sharedAttr[0]], allAttrRows: sharedAttr, customerRows: cust, invoiceRows: inv,
    }).conn, PEST, { now: NOW });
    expect(pestRes).toMatchObject({ tripped: false, wonCustomers: 1, recurringWonCustomers: 1 });

    // Lawn tries to claim the same customer after spending $850 -> 0 won customers -> TRIPS!
    const lawnRes = await routeFillCpa.evaluateCpaGuard(makeConn({
      spendRows: [{ cost: '850' }], attrRows: [sharedAttr[1]], allAttrRows: sharedAttr, customerRows: cust, invoiceRows: inv,
    }).conn, LAWN, { now: NOW });
    expect(lawnRes).toMatchObject({ tripped: true, wonCustomers: 0, recurringWonCustomers: 0, trigger: 'cpa_ceiling' });
  });

  test('first-touch ownership resolves linked lead customer_id when attribution row customer_id is null or stale, and ignores deleted leads', async () => {
    const sharedAttr = [
      { id: 'a-del', campaign_id: 'c-other', customer_id: 'cust-1', lead_id: 'lead-deleted', lead_date: '2026-12-01', created_at: '2026-12-01T10:00:00Z' },
      { id: 'a-pest', campaign_id: 'c-pest', customer_id: null, lead_id: 'lead-pest', lead_date: '2026-12-05', created_at: '2026-12-05T14:00:00Z' },
      { id: 'a-lawn', campaign_id: 'c-lawn', customer_id: null, lead_id: 'lead-lawn', lead_date: '2026-12-06', created_at: '2026-12-06T14:00:00Z' },
    ];
    const leads = [
      { id: 'lead-deleted', customer_id: 'cust-1', deleted_at: '2026-12-02T00:00:00Z', status: 'qualified', is_qualified: true },
      { id: 'lead-pest', customer_id: 'cust-1', deleted_at: null, status: 'qualified', is_qualified: true },
      { id: 'lead-lawn', customer_id: 'cust-1', deleted_at: null, status: 'qualified', is_qualified: true },
    ];
    const cust = [{ id: 'cust-1', first_name: 'Ana', last_name: 'Buyer', phone: '+19415550101', email: 'a@example.com', created_at: '2026-12-05T14:00:00Z' }];
    const inv = [{ customer_id: 'cust-1', paid_at: '2026-12-07T14:00:00Z', created_at: '2026-12-07T14:00:00Z' }];

    const pestRes = await routeFillCpa.evaluateCpaGuard(makeConn({
      spendRows: [{ cost: '400' }], attrRows: [sharedAttr[1]], allAttrRows: sharedAttr, leadRows: leads, customerRows: cust, invoiceRows: inv,
    }).conn, PEST, { now: NOW });
    expect(pestRes).toMatchObject({ tripped: false, wonCustomers: 1 });

    const lawnRes = await routeFillCpa.evaluateCpaGuard(makeConn({
      spendRows: [{ cost: '850' }], attrRows: [sharedAttr[2]], allAttrRows: sharedAttr, leadRows: leads, customerRows: cust, invoiceRows: inv,
    }).conn, LAWN, { now: NOW });
    expect(lawnRes).toMatchObject({ tripped: true, wonCustomers: 0, trigger: 'cpa_ceiling' });
  });

  test('earliest unattributed touch without campaign_id or lead_source_detail is NOT treated as owned by every campaign', async () => {
    const sharedAttr = [
      { id: 'a-web', campaign_id: null, lead_source_detail: null, customer_id: 'cust-1', lead_id: null, lead_date: '2026-12-01', created_at: '2026-12-01T10:00:00Z' },
      { id: 'a-pest', campaign_id: 'c-pest', customer_id: 'cust-1', lead_id: null, lead_date: '2026-12-05', created_at: '2026-12-05T10:00:00Z' },
      { id: 'a-lawn', campaign_id: 'c-lawn', customer_id: 'cust-1', lead_id: null, lead_date: '2026-12-06', created_at: '2026-12-06T10:00:00Z' },
    ];
    const cust = [{ id: 'cust-1', first_name: 'Ana', last_name: 'Web', phone: '+19415550101', email: 'a@example.com', created_at: '2026-12-01T10:00:00Z' }];
    const inv = [{ customer_id: 'cust-1', paid_at: '2026-12-07T14:00:00Z', created_at: '2026-12-07T14:00:00Z' }];

    const pestRes = await routeFillCpa.evaluateCpaGuard(makeConn({
      spendRows: [{ cost: '850' }], attrRows: [sharedAttr[1]], allAttrRows: sharedAttr, customerRows: cust, invoiceRows: inv,
    }).conn, PEST, { now: NOW });
    const lawnRes = await routeFillCpa.evaluateCpaGuard(makeConn({
      spendRows: [{ cost: '850' }], attrRows: [sharedAttr[2]], allAttrRows: sharedAttr, customerRows: cust, invoiceRows: inv,
    }).conn, LAWN, { now: NOW });
    expect(pestRes).toMatchObject({ tripped: true, wonCustomers: 0, trigger: 'cpa_ceiling' });
    expect(lawnRes).toMatchObject({ tripped: true, wonCustomers: 0, trigger: 'cpa_ceiling' });
  });

  test('cleared joined_lead tombstone (leadId: null, strategy: joined_lead) does NOT fall back to call.customer_id', async () => {
    const { conn } = makeConn({
      spendRows: [{ cost: '350' }],
      attrRows: [],
      bridgedCallRows: [{
        id: 'call-tomb', customer_id: 'cust-tomb', twilio_call_sid: 'CAtomb', processing_token: null,
        processing_status: 'processed', created_at: '2026-12-10T16:00:00Z',
        metadata: { google_ads_call_bridge: { campaignId: '24535212382', leadMatch: { leadId: null, strategy: 'joined_lead' } } },
      }],
      customerRows: [{ id: 'cust-tomb', first_name: 'Tom', last_name: 'Stone', phone: '+19415550222', email: 'tom@example.com', created_at: '2026-12-10T16:05:00Z' }],
      visitRows: [{ customer_id: 'cust-tomb', created_at: '2026-12-10T16:10:00Z', held_at: null }],
    });
    const res = await routeFillCpa.evaluateCpaGuard(conn, PEST, { now: NOW });
    expect(res).toMatchObject({ tripped: true, qualifiedLeads: 0, wonCustomers: 0, trigger: 'zero_qualified_leads' });
  });

  test('bridged phone-call winner via source_call_log_id counts as wonCustomer and prevents false $300 zero-lead trip', async () => {
    const { conn } = makeConn({
      spendRows: [{ cost: '350' }],
      attrRows: [],
      bridgedCallRows: [{
        id: 'call-99', customer_id: null, twilio_call_sid: 'CA99', processing_token: null,
        processing_status: 'processed', created_at: '2026-12-10T16:00:00Z',
        metadata: { google_ads_call_bridge: { campaignId: '24535212382' } },
      }],
      callVisitRows: [{ source_call_log_id: 'call-99', customer_id: 'cust-phone', held_at: null }],
      customerRows: [{ id: 'cust-phone', first_name: 'Bob', last_name: 'Caller', phone: '+19415550202', email: 'bob@example.com', waveguard_tier: null, monthly_rate: 0, created_at: '2026-12-10T16:05:00Z' }],
      visitRows: [{ customer_id: 'cust-phone', created_at: '2026-12-10T16:10:00Z', held_at: null }],
    });
    const res = await routeFillCpa.evaluateCpaGuard(conn, PEST, { now: NOW });
    expect(res).toMatchObject({ tripped: false, qualifiedLeads: 0, wonCustomers: 1, recurringWonCustomers: 0, trigger: null });
  });

  test('bridged phone calls across two campaigns award first-touch ownership ONLY to the earliest campaign', async () => {
    const sharedCalls = [
      {
        id: 'call-pest-1', customer_id: 'cust-both', twilio_call_sid: 'CA1', processing_token: null,
        processing_status: 'processed', created_at: '2026-12-08T15:00:00Z',
        metadata: { google_ads_call_bridge: { campaignId: '24535212382' } },
      },
      {
        id: 'call-lawn-2', customer_id: 'cust-both', twilio_call_sid: 'CA2', processing_token: null,
        processing_status: 'processed', created_at: '2026-12-09T15:00:00Z',
        metadata: { google_ads_call_bridge: { campaignId: '24535212391' } },
      },
    ];
    const sharedCust = [{ id: 'cust-both', first_name: 'Sam', last_name: 'Dual', phone: '+19415550299', email: 'sam@example.com', created_at: '2026-12-08T15:05:00Z' }];
    const sharedVisit = [{ customer_id: 'cust-both', created_at: '2026-12-10T15:00:00Z', held_at: null }];

    const pestRes = await routeFillCpa.evaluateCpaGuard(makeConn({
      spendRows: [{ cost: '350' }], bridgedCallRows: sharedCalls, customerRows: sharedCust, visitRows: sharedVisit,
    }).conn, PEST, { now: NOW });
    expect(pestRes).toMatchObject({ tripped: false, wonCustomers: 1, trigger: null });

    const lawnRes = await routeFillCpa.evaluateCpaGuard(makeConn({
      spendRows: [{ cost: '350' }], bridgedCallRows: sharedCalls, customerRows: sharedCust, visitRows: sharedVisit,
    }).conn, LAWN, { now: NOW });
    expect(lawnRes).toMatchObject({ tripped: true, wonCustomers: 0, trigger: 'zero_qualified_leads' });
  });

  test('excludes existing pre-lead customers (prior visit or older invoice) from ad wonCustomers', async () => {
    const { conn } = makeConn({
      spendRows: [{ cost: '850' }],
      attrRows: [
        { id: 'a-old', campaign_id: 'c-pest', customer_id: 'cust-existing', lead_id: null, lead_date: '2026-12-10' },
        { id: 'a-debt', campaign_id: 'c-pest', customer_id: 'cust-predebt', lead_id: null, lead_date: '2026-12-10' },
      ],
      customerRows: [
        { id: 'cust-existing', first_name: 'Old', last_name: 'Client', phone: '+19415550301', email: 'old@example.com', created_at: '2025-01-01T12:00:00Z' },
        { id: 'cust-predebt', first_name: 'Past', last_name: 'Due', phone: '+19415550302', email: 'debt@example.com', created_at: '2025-05-01T12:00:00Z' },
      ],
      visitRows: [
        // Existing customer had a prior visit in Oct AND booked a new visit in Dec -> excluded!
        { customer_id: 'cust-existing', created_at: '2026-10-01T12:00:00Z', held_at: null },
        { customer_id: 'cust-existing', created_at: '2026-12-11T12:00:00Z', held_at: null },
      ],
      invoiceRows: [
        // Pre-lead invoice created Nov 1, paid Dec 11 -> excluded!
        { customer_id: 'cust-predebt', created_at: '2026-11-01T12:00:00Z', paid_at: '2026-12-11T12:00:00Z' },
      ],
    });
    const res = await routeFillCpa.evaluateCpaGuard(conn, PEST, { now: NOW });
    expect(res).toMatchObject({ tripped: true, wonCustomers: 0, trigger: 'cpa_ceiling' });
  });
});

describe('route-fill-cpa integer-cent math, $500 early warning, and persistent latch', () => {
  test('integer-cent CPA catches $800.01 / 2 wins (> $400) and latches until cpa_guard_reset_at advances', async () => {
    const twoCustomers = [
      { id: 'c1', first_name: 'Ann', last_name: 'One', phone: '+19415550401', email: 'a1@example.com', created_at: '2026-12-01T12:00:00Z' },
      { id: 'c2', first_name: 'Ben', last_name: 'Two', phone: '+19415550402', email: 'b2@example.com', created_at: '2026-12-02T12:00:00Z' },
    ];
    const twoAttr = [
      { id: 'a1', campaign_id: 'c-pest', customer_id: 'c1', lead_id: null, lead_date: '2026-12-01' },
      { id: 'a2', campaign_id: 'c-pest', customer_id: 'c2', lead_id: null, lead_date: '2026-12-02' },
    ];
    const twoInv = [
      { customer_id: 'c1', created_at: '2026-12-03T12:00:00Z', paid_at: '2026-12-03T12:00:00Z' },
      { customer_id: 'c2', created_at: '2026-12-04T12:00:00Z', paid_at: '2026-12-04T12:00:00Z' },
    ];

    const first = makeConn({ spendRows: [{ cost: '800.01' }], attrRows: twoAttr, customerRows: twoCustomers, invoiceRows: twoInv });
    const tripped = await routeFillCpa.evaluateCpaGuard(first.conn, PEST, { now: NOW });
    expect(tripped).toMatchObject({ tripped: true, latched: false, wonCustomers: 2, trigger: 'cpa_ceiling' });
    expect(JSON.parse(first.store[routeFillCpa.CPA_LATCH_KEY])['c-pest']).toMatchObject({ resetAt: null, trigger: 'cpa_ceiling' });

    // Spend later drops below $800 as old days age out -> stays tripped via latch!
    const aged = makeConn({ spendRows: [{ cost: '200.00' }], settings: first.store });
    const stillLatched = await routeFillCpa.evaluateCpaGuard(aged.conn, PEST, { now: NOW });
    expect(stillLatched).toMatchObject({ tripped: true, latched: true, trigger: 'latched' });

    // Owner fixes campaign and sets cpa_guard_reset_at = '2026-12-20' -> latch clears cleanly!
    const resetCamp = { ...PEST, metadata: { route_line: 'pest', cpa_guard_reset_at: '2026-12-20' } };
    const afterReset = await routeFillCpa.evaluateCpaGuard(makeConn({ spendRows: [{ cost: '50.00' }], settings: first.store }).conn, resetCamp, { now: NOW });
    expect(afterReset).toMatchObject({ tripped: false, latched: false, trigger: null });

    // Transient DB error reading CPA latch MUST propagate instead of falsely returning tripped: false!
    const brokenConn = (table) => {
      if (table === 'system_settings') return { where: () => ({ first: () => Promise.reject(new Error('db timeout')) }) };
      throw new Error(`Unexpected table ${table}`);
    };
    await expect(routeFillCpa.evaluateCpaGuard(brokenConn, PEST, { now: NOW })).rejects.toThrow('db timeout');

    // Failed latch write preserves immediate stop, surfaces latchError, and retries persistence on the next tick even after spend rolls down!
    const base = makeConn({ spendRows: [{ cost: '850.00' }] });
    const failWriteConn = (table) => (table === 'system_settings'
      ? {
        where: () => ({ first: () => Promise.resolve(null) }),
        insert: () => ({ onConflict: () => ({ merge: () => Promise.reject(new Error('settings write failed')) }) }),
      }
      : base.conn(table));
    const trippedWithErr = await routeFillCpa.evaluateCpaGuard(failWriteConn, PEST, { now: NOW });
    expect(trippedWithErr).toMatchObject({ tripped: true, trigger: 'zero_qualified_leads', latchError: 'settings write failed' });

    const recovered = makeConn({ spendRows: [{ cost: '100.00' }] });
    const retried = await routeFillCpa.evaluateCpaGuard(recovered.conn, PEST, { now: NOW });
    expect(retried).toMatchObject({ tripped: true, latched: true, trigger: 'latched' });
    expect(retried.latchError).toBeUndefined();
    expect(JSON.parse(recovered.store[routeFillCpa.CPA_LATCH_KEY])['c-pest']).toMatchObject({ resetAt: null, trigger: 'zero_qualified_leads' });
  });

  test('$500 zero-win early warning fires composeAdminAlert-valid owner alert without tripping hard stop', async () => {
    const { conn } = makeConn({
      spendRows: [{ cost: '525.00' }],
      attrRows: [{ id: 'a1', campaign_id: 'c-pest', customer_id: 'c1', lead_id: null, lead_date: '2026-12-10' }],
      customerRows: [{ id: 'c1', first_name: 'Pat', last_name: 'Lead', phone: '+19415550501', email: 'pat@example.com', created_at: '2026-12-10T12:00:00Z' }],
    });
    const res = await routeFillCpa.evaluateCpaGuard(conn, PEST, { now: NOW });
    expect(res).toMatchObject({ tripped: false, qualifiedLeads: 1, wonCustomers: 0, earlyZeroWinWarning: true });

    await require('../services/ads/portfolio-spend-watch').notifyPortfolioSpend({ error: 'unreadable' }, { now: NOW, issues: [routeFillCpa.zeroWinIssue(PEST)] });
    expect(mockNotifyAdmin).toHaveBeenCalledWith(
      'lead',
      'Leads — Route Fill ad spent 500 with no wins',
      expect.stringContaining('500 dollars with no won customers'),
      expect.objectContaining({ bell: true, dedupeKey: 'ads-spend:2026-12', link: '/admin/ppc?tab=route-fill' }),
    );
  });
});
