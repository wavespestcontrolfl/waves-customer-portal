'use strict';

jest.mock('../services/notification-service', () => {
  const actual = jest.requireActual('../services/notification-service');
  return { ...actual, notifyAdmin: jest.fn() };
});

jest.mock('../services/admin-alert-compose', () => {
  const actual = jest.requireActual('../services/admin-alert-compose');
  return { ...actual, raiseAdminAlert: jest.fn() };
});

const { raiseAdminAlert } = require('../services/admin-alert-compose');
const {
  bookingMatchesDraft,
  visitDisplayAddress,
  attachVisitPropertyAddresses,
} = require('../services/lead-estimate-auto-send');
const {
  SELF_BOOKED_ASSESSMENT_SOURCES,
  visitFilter,
  staffActionExistsSql,
} = require('../services/sms-staff-action-answers');
const {
  selectUnsentRecentDrafts,
  runUnsentDraftQuotesAlarm,
} = require('../services/lead-quote-sla-alarms');
const {
  classify,
  judge,
} = require('../services/admin-alert-relevance');
const {
  runUntouchedLeadsMorningBell,
  runUntouchedLeadsMorningBellIfDue,
  isInMorningRunWindowET,
  selectUntouchedLeads,
  composeUntouchedLeadsAlert,
  KEY_PREFIX,
} = require('../services/untouched-leads-morning-bell');

function makeChain(resultFn, state = {}) {
  const chain = {
    where: jest.fn().mockImplementation(function w(a, b, c) {
      if (typeof a === 'function') a.call(chain, chain);
      else if (typeof a === 'object' && a !== null) Object.assign(state, a);
      else if (c !== undefined) state[a] = c;
      else if (b !== undefined) state[a] = b;
      return chain;
    }),
    whereNull: jest.fn().mockReturnThis(),
    whereNotNull: jest.fn().mockReturnThis(),
    whereIn: jest.fn().mockImplementation((col, vals) => { state[`in:${col}`] = vals; return chain; }),
    whereNotIn: jest.fn().mockReturnThis(),
    whereRaw: jest.fn().mockReturnThis(),
    orWhere: jest.fn().mockReturnThis(),
    orWhereIn: jest.fn().mockReturnThis(),
    orWhereNotIn: jest.fn().mockReturnThis(),
    orWhereRaw: jest.fn().mockReturnThis(),
    orderBy: jest.fn().mockReturnThis(),
    orderByRaw: jest.fn().mockReturnThis(),
    limit: jest.fn().mockReturnThis(),
    select: jest.fn().mockImplementation(() => Promise.resolve(resultFn('select', state))),
    first: jest.fn().mockImplementation(() => Promise.resolve(resultFn('first', state))),
    update: jest.fn().mockImplementation((patch) => Promise.resolve(resultFn('update', state, patch))),
  };
  return chain;
}

function makeFakeConn(handlers) {
  const conn = jest.fn((table) => makeChain(handlers[table] || (() => []), { table }));
  conn.raw = jest.fn((sql, binds) => ({ sql, binds }));
  conn.fn = { now: jest.fn(() => 'NOW()') };
  return conn;
}

beforeEach(() => {
  jest.clearAllMocks();
});

describe('Fix 1: bookingMatchesDraft matches null-property_id drafts against customer_properties address', () => {
  test('matches draft with address and null property_id against visit hydrated from customer_properties', async () => {
    const draft = {
      id: 'est-1',
      customer_id: 'cust-1',
      property_id: null,
      address: '1000 Baycross Dr, Lakewood Ranch, FL 34202',
      created_at: '2026-12-11T17:33:10Z',
    };
    const rawVisit = {
      id: 'visit-1',
      customer_id: 'cust-1',
      property_id: 'prop-1',
      source_estimate_id: null,
      service_address_line1: null,
      created_at: '2026-12-11T18:12:29Z',
    };
    const conn = makeFakeConn({
      customer_properties: () => [
        { id: 'prop-1', address_line1: '1000 Baycross Drive', address_line2: null, city: 'Lakewood Ranch', state: 'FL', zip: '34202' },
      ],
    });
    const [hydrated] = await attachVisitPropertyAddresses(conn, [rawVisit]);
    expect(visitDisplayAddress(hydrated)).toBe('1000 Baycross Drive, Lakewood Ranch, FL 34202');
    expect(bookingMatchesDraft(hydrated, draft)).toBe(true);

    // Different house on same customer still does NOT falsely match
    const otherDraft = { ...draft, address: '2222 Oak St, Sarasota, FL 34236' };
    expect(bookingMatchesDraft(hydrated, otherDraft)).toBe(false);
  });

  test('runUnsentDraftQuotesAlarm excludes draft when self-booked Waves Assessment matches via customer_properties', async () => {
    const now = new Date('2026-12-12T22:30:00Z');
    let estCalls = 0;
    const conn = makeFakeConn({
      estimates: () => {
        estCalls += 1;
        if (estCalls === 1) {
          return [{
            id: 'draft-prospect',
            status: 'draft',
            customer_id: 'cust-1',
            property_id: null,
            address: '1000 Baycross Dr, Lakewood Ranch, FL 34202',
            customer_name: 'Jordan Prospect',
            annual_total: 420,
            created_at: '2026-12-11T17:33:10Z',
          }];
        }
        return [];
      },
      scheduled_services: () => [{
        customer_id: 'cust-1',
        property_id: 'prop-1',
        source_estimate_id: null,
        service_address_line1: null,
        created_at: '2026-12-11T18:12:29Z',
      }],
      customer_properties: () => [{
        id: 'prop-1',
        address_line1: '1000 Baycross Dr',
        city: 'Lakewood Ranch',
        state: 'FL',
        zip: '34202',
      }],
      notifications: () => [],
      leads: () => [],
    });

    const res = await runUnsentDraftQuotesAlarm({ now, conn, calendar: { closed: new Set() } });
    expect(res).toEqual({ skipped: false, count: 0, alerted: false });
    expect(raiseAdminAlert).not.toHaveBeenCalled();

    // Sanity check direct selector with same-address service_address_line1
    const kept = selectUnsentRecentDrafts(
      [{ id: 'd2', status: 'draft', customer_id: 'c2', property_id: null, address: '500 Pine Ave, Bradenton, FL 34205', created_at: '2026-12-12T15:00:00Z' }],
      [],
      {
        now,
        bookedByCustomer: new Map([['c2', [{
          property_id: null,
          service_address_line1: '500 Pine Ave',
          service_address_city: 'Bradenton',
          service_address_state: 'FL',
          service_address_zip: '34205',
          created_at: '2026-12-12T16:00:00Z',
        }]]]),
      },
    );
    expect(kept).toEqual([]);
  });
});

describe('Fix 2: inspection_link self-booked Waves Assessment resolves prior intake SMS thread', () => {
  test('visitFilter and staffActionExistsSql allow inspection_link alongside staff source_action while excluding generic self_booked', () => {
    expect(SELF_BOOKED_ASSESSMENT_SOURCES).toEqual(['inspection_link']);
    const sql = staffActionExistsSql('li.customer_id', 'li.created_at');
    expect(sql).toContain("staff_visit.source IN ('inspection_link')");
    expect(sql).toContain("staff_visit.source_action IN ('admin_manual', 'admin_ib', 'admin_new_caller')");
    expect(sql).not.toContain("'self_booked'");

    const ops = [];
    const sub = {
      whereIn: (c, v) => { ops.push(['whereIn', c, v]); return sub; },
      orWhereIn: (c, v) => { ops.push(['orWhereIn', c, v]); return sub; },
      whereNull: (c) => { ops.push(['whereNull', c]); return sub; },
      orWhereNotIn: (c, v) => { ops.push(['orWhereNotIn', c, v]); return sub; },
    };
    const root = {
      whereNull: (c) => { ops.push(['whereNull', c]); return root; },
      where: (fn) => { fn(sub); return root; },
    };
    visitFilter(root);
    expect(ops).toContainEqual(['orWhereIn', 'ss.source', ['inspection_link']]);
  });
});

describe('Fix 3: quote_wizard new_lead bells classify and close on real handoff/booking, never bare sent_at', () => {
  const LEAD_ID = '11111111-2222-4333-8444-555555555555';
  const DUP_ID = '99999999-2222-4333-8444-555555555555';
  const T0 = new Date('2026-12-07T12:20:55Z');
  const AFTER = new Date('2026-12-07T13:00:00Z');

  test('classifies createdLead:true quote_wizard new_lead bells while leaving duplicates and follow-up drafts untouched', () => {
    const wizardBell = {
      category: 'new_lead',
      link: `/admin/leads?lead=${LEAD_ID}`,
      created_at: T0,
      metadata: { leadId: LEAD_ID, createdLead: true },
    };
    const duplicateBell = {
      category: 'new_lead',
      link: `/admin/leads?lead=${LEAD_ID}`,
      created_at: T0,
      metadata: { leadId: LEAD_ID, duplicateOfLeadId: DUP_ID },
    };
    const followUpBell = {
      category: 'new_lead',
      link: `/admin/leads?lead=${LEAD_ID}`,
      created_at: T0,
      metadata: { leadId: LEAD_ID, estimateId: DUP_ID },
    };
    expect(classify(wizardBell)?.key).toBe('quote_wizard_new_lead');
    expect(classify(duplicateBell)).toBeNull();
    expect(classify(followUpBell)).toBeNull();
  });

  test('quoteWizardNewLeadMovedOn ignores bare sent_at and closes on real quoteHandedOff or booked visit', () => {
    const cls = classify({
      category: 'new_lead',
      link: `/admin/leads?lead=${LEAD_ID}`,
      created_at: T0,
      metadata: { leadId: LEAD_ID, createdLead: true },
    });
    const base = {
      lead: { id: LEAD_ID, status: 'new', deleted_at: null },
      bellAt: T0,
      estimate: { sent_at: AFTER }, // bare publishWebsiteQuote sent_at — must NOT close!
      leadQuotedAt: AFTER, // bare sent_at — must NOT close!
      leadPhoneQuotedAt: null,
      quoteHandedOff: false,
      leadBookedAt: null,
      contact: null,
    };
    expect(judge(cls, base).reason).toBeNull();
    expect(judge(cls, { ...base, quoteHandedOff: true }).reason).toBe('Estimate was sent');
    expect(judge(cls, { ...base, leadBookedAt: AFTER }).reason).toBe('A visit was booked');
    expect(judge(cls, { ...base, lead: { ...base.lead, status: 'handled' } }).reason).toBe('Request was handled');
  });
});

describe('Fix 4: untouched-leads-morning-bell catches 24h–14d leads with zero human touch across all channels', () => {
  const NOW = new Date('2026-12-15T13:35:00Z'); // 8:35 AM ET

  test('selectUntouchedLeads catches voicemail, website quote, and auto-text-only form leads while excluding booked assessments and human replies', () => {
    const leads = [
      { id: 'l-vm', first_name: 'Pat', last_name: 'Caller', phone: '9415550101', customer_id: 'c-vm', lead_type: 'voicemail', first_contact_channel: 'call', status: 'new', service_interest: 'Rodent Control', first_contact_at: '2026-12-13T18:00:00Z' },
      { id: 'l-qw', first_name: 'Sam', last_name: 'Lawn', phone: '9415550102', customer_id: 'c-qw', lead_type: 'quote_wizard', first_contact_channel: 'website_quote', status: 'new', service_interest: 'Recurring Lawn Care', first_contact_at: '2026-12-08T12:00:00Z' },
      { id: 'l-auto', first_name: 'Kim', last_name: 'Form', phone: '9415550103', customer_id: 'c-auto', lead_type: 'form_submission', first_contact_channel: 'form', status: 'contacted', service_interest: 'One-Time Pest Control', first_contact_at: '2026-12-10T15:00:00Z' },
      // Already booked Waves Assessment -> MUST BE EXCLUDED
      { id: 'l-booked', first_name: 'Alex', last_name: 'Booked', phone: '9415550104', customer_id: 'c-booked', lead_type: 'form_submission', first_contact_channel: 'form', status: 'contacted', first_contact_at: '2026-12-11T17:33:00Z' },
      // Human replied by text -> MUST BE EXCLUDED
      { id: 'l-replied', first_name: 'Taylor', last_name: 'Replied', phone: '9415550105', customer_id: 'c-replied', lead_type: 'form_submission', first_contact_channel: 'form', status: 'contacted', first_contact_at: '2026-12-11T17:00:00Z' },
      // Fresh (< 24h) -> handled by lead-speed-sla, NOT morning bell
      { id: 'l-fresh', first_name: 'Fresh', last_name: 'Lead', phone: '9415550106', customer_id: 'c-fresh', lead_type: 'form_submission', first_contact_channel: 'form', status: 'new', first_contact_at: '2026-12-15T01:00:00Z' },
      // Spam call disposition -> excluded
      { id: 'l-spam', first_name: 'Spam', last_name: 'Bot', phone: '9415550107', twilio_call_sid: 'CA-spam', lead_type: 'inbound_call', first_contact_channel: 'call', status: 'new', first_contact_at: '2026-12-12T12:00:00Z' },
      // Completed human-answered origin call -> already spoke with a person, excluded
      { id: 'l-answered', first_name: 'Spoke', last_name: 'Caller', phone: '9415550108', twilio_call_sid: 'CA-human', lead_type: 'inbound_call', first_contact_channel: 'call', status: 'contacted', first_contact_at: '2026-12-12T12:00:00Z' },
    ];
    const callLogBySid = new Map([
      ['CA-spam', { disposition: 'spam_discarded', source: 'twilio' }],
      ['CA-human', { disposition: 'callback_task_created', source: 'twilio', answered_by: 'human', status: 'completed' }],
    ]);
    const events = {
      byOwner: new Map([
        ['c:c-booked', [{ atMs: new Date('2026-12-11T18:12:00Z').getTime(), originOf: [] }]],
        ['c:c-replied', [{ atMs: new Date('2026-12-11T19:00:00Z').getTime(), originOf: [] }]],
      ]),
      byEstimateId: new Map(),
    };

    const picked = selectUntouchedLeads(leads, { now: NOW, callLogBySid, events });
    expect(picked.map((l) => l.id)).toEqual(['l-qw', 'l-auto', 'l-vm']);

    const alert = composeUntouchedLeadsAlert(picked, NOW);
    expect(alert.spec.action).toBe('3 leads waiting over 24h with no reply');
    expect(alert.detail).toContain('Sam Lawn · website quote');
    expect(alert.detail).toContain('Pat Caller · voicemail');
  });

  test('runUntouchedLeadsMorningBell raises dated bell and retires prior open morning bells', async () => {
    const updates = [];
    const conn = makeFakeConn({
      leads: () => [{
        id: 'l-1',
        first_name: 'Sam',
        last_name: 'Lawn',
        phone: '9415550102',
        customer_id: 'c-1',
        lead_type: 'quote_wizard',
        first_contact_channel: 'website_quote',
        service_interest: 'Recurring Lawn Care',
        status: 'new',
        first_contact_at: '2026-12-10T12:00:00Z',
        created_at: '2026-12-10T12:00:00Z',
      }],
      call_log: () => [],
      'call_log as cl': () => [],
      'sms_log as os': () => [],
      scheduled_services: () => [],
      estimates: () => [],
      notifications: (op, state, patch) => {
        if (op === 'update') { updates.push(patch); return 1; }
        return [];
      },
    });
    raiseAdminAlert.mockResolvedValueOnce({ id: 'notif-morning-1', suppressed: false });

    const res = await runUntouchedLeadsMorningBell({ now: NOW, conn, calendar: { closed: new Set() } });
    expect(res).toEqual({ skipped: false, scanned: 1, count: 1, alerted: true });
    expect(raiseAdminAlert).toHaveBeenCalledWith(
      'alert',
      expect.objectContaining({ area: 'Leads', link: '/admin/leads?lead=l-1' }),
      expect.objectContaining({
        dedupeKey: `${KEY_PREFIX}:2026-12-15`,
        bell: true,
        metadata: { untouched_lead_ids: ['l-1'] },
      }),
    );
    expect(updates).toHaveLength(1);
  });

  test('runUntouchedLeadsMorningBellIfDue enforces Mon–Sat 8:35–10:00 AM ET window and once-per-day idempotency', async () => {
    // 2026-12-13 is Sunday (8:35 AM ET = 13:35 UTC) -> skipped
    expect(isInMorningRunWindowET(new Date('2026-12-13T13:35:00Z'))).toBe(false);
    // 2026-12-15 Tuesday 8:30 AM ET -> too early
    expect(isInMorningRunWindowET(new Date('2026-12-15T13:30:00Z'))).toBe(false);
    // 2026-12-15 Tuesday 8:35 AM ET -> inside window
    expect(isInMorningRunWindowET(NOW)).toBe(true);
    // Already ran today -> skips without raising a second bell
    const conn = makeFakeConn({
      notifications: (op) => (op === 'first' ? { id: 'already-there' } : []),
    });
    const skipped = await runUntouchedLeadsMorningBellIfDue({ now: NOW, conn, calendar: { closed: new Set() } });
    expect(skipped).toEqual({ skipped: true, reason: 'already_ran_today', count: 0, alerted: false });
    expect(raiseAdminAlert).not.toHaveBeenCalled();
  });
});
