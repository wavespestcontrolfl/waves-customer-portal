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
  assessmentIntakeBookingSql,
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
  findTouchedLeadIds,
  KEY_PREFIX,
  PAGE_SIZE,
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

  test('hydrates missing fields on partial visit stamps when populated fields agree, and refuses merge on disagreement', async () => {
    const draft = {
      id: 'est-partial',
      customer_id: 'cust-1',
      property_id: null,
      address: '1000 Baycross Dr, Lakewood Ranch, FL 34202',
      created_at: '2026-12-11T17:33:10Z',
    };
    const conn = makeFakeConn({
      customer_properties: () => [
        { id: 'prop-1', address_line1: '1000 Baycross Drive', address_line2: null, city: 'Lakewood Ranch', state: 'FL', zip: '34202' },
      ],
    });
    const partialAgree = {
      id: 'visit-partial',
      customer_id: 'cust-1',
      property_id: 'prop-1',
      service_address_line1: null,
      service_address_state: 'FL',
      created_at: '2026-12-11T18:12:29Z',
    };
    const partialDisagree = {
      id: 'visit-disagree',
      customer_id: 'cust-1',
      property_id: 'prop-1',
      service_address_line1: '9999 Different Way',
      service_address_state: 'FL',
      created_at: '2026-12-11T18:12:29Z',
    };
    const [hydratedAgree, hydratedDisagree] = await attachVisitPropertyAddresses(conn, [partialAgree, partialDisagree]);
    expect(visitDisplayAddress(hydratedAgree)).toBe('1000 Baycross Drive, Lakewood Ranch, FL 34202');
    expect(bookingMatchesDraft(hydratedAgree, draft)).toBe(true);

    // Disagreeing partial stamp must fail closed (never merge unrelated customer_properties fields)
    expect(hydratedDisagree.cp_address_line1).toBeUndefined();
    expect(bookingMatchesDraft(hydratedDisagree, draft)).toBe(false);
  });

  test('normalizes bare unit numbers in address_line2 and deduplicates inline unit when matching drafts', async () => {
    const draft = {
      id: 'est-unit',
      customer_id: 'cust-u',
      property_id: null,
      address: '100 Main St Unit 204, Sarasota, FL 34236',
      created_at: '2026-12-11T17:00:00Z',
    };
    const conn = makeFakeConn({
      customer_properties: () => [
        { id: 'prop-u1', address_line1: '100 Main St', address_line2: '204', city: 'Sarasota', state: 'FL', zip: '34236' },
        { id: 'prop-u2', address_line1: '100 Main St Apt 204', address_line2: '204', city: 'Sarasota', state: 'FL', zip: '34236' },
      ],
    });
    const [vBare, vDup] = await attachVisitPropertyAddresses(conn, [
      { id: 'v-u1', customer_id: 'cust-u', property_id: 'prop-u1', service_address_line1: null, created_at: '2026-12-11T18:00:00Z' },
      { id: 'v-u2', customer_id: 'cust-u', property_id: 'prop-u2', service_address_line1: null, created_at: '2026-12-11T18:00:00Z' },
    ]);
    expect(visitDisplayAddress(vBare)).toBe('100 Main St Unit 204, Sarasota, FL 34236');
    expect(visitDisplayAddress(vDup)).toBe('100 Main St Unit 204, Sarasota, FL 34236');
    expect(bookingMatchesDraft(vBare, draft)).toBe(true);
    expect(bookingMatchesDraft(vDup, draft)).toBe(true);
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
  test('visitFilter and staffActionExistsSql share strict Waves Assessment prospect intake predicate', () => {
    expect(SELF_BOOKED_ASSESSMENT_SOURCES).toEqual(['inspection_link']);
    const predicate = assessmentIntakeBookingSql('staff_visit');
    expect(predicate).toContain("staff_visit.source IN ('inspection_link')");
    expect(predicate).toContain("staff_visit.service_type = 'Waves Assessment'");
    expect(predicate).toContain("COALESCE(intake_cust.pipeline_stage, '') NOT IN (");
    expect(predicate).toContain("'active_customer'");
    expect(predicate).toContain('intake_lead.converted_at IS NULL');
    expect(predicate).toContain("intake_sms.message_type IN ('auto_reply', 'voicemail_quote_link', 'missed_call')");

    const sql = staffActionExistsSql('li.customer_id', 'li.created_at', { peerSql: 'li.peer', endpointSql: 'li.endpoint' });
    expect(sql).toContain("intake_sms.status = 'delivered'");
    expect(sql).toContain('intake_sms.created_at <= li.created_at');
    expect(sql).toContain('li.peer');
    expect(sql).toContain('li.endpoint');
    expect(sql).toContain("staff_visit.source_action IN ('admin_manual', 'admin_ib', 'admin_new_caller')");
    expect(sql).not.toContain("'self_booked'");

    const ops = [];
    const sub = {
      whereIn: (c, v) => { ops.push(['whereIn', c, v]); return sub; },
      orWhereRaw: (raw) => { ops.push(['orWhereRaw', raw]); return sub; },
      whereNull: (c) => { ops.push(['whereNull', c]); return sub; },
      orWhereNotIn: (c, v) => { ops.push(['orWhereNotIn', c, v]); return sub; },
    };
    const root = {
      whereNull: (c) => { ops.push(['whereNull', c]); return root; },
      where: (fn) => { fn(sub); return root; },
    };
    visitFilter(root);
    expect(ops).toContainEqual(['orWhereRaw', assessmentIntakeBookingSql('ss')]);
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
      // Viewed self-service website quote with zero human contact -> MUST BE INCLUDED
      { id: 'l-viewed', first_name: 'Casey', last_name: 'Viewed', phone: '9415550109', customer_id: 'c-viewed', lead_type: 'quote_wizard', first_contact_channel: 'website_quote', status: 'estimate_viewed', service_interest: 'Quarterly Pest Control', first_contact_at: '2026-12-09T12:00:00Z' },
      // Completed human-answered origin call -> already spoke with a person, excluded
      { id: 'l-answered', first_name: 'Spoke', last_name: 'Caller', phone: '9415550108', twilio_call_sid: 'CA-human', lead_type: 'inbound_call', first_contact_channel: 'call', status: 'contacted', first_contact_at: '2026-12-12T12:00:00Z' },
    ];
    const callLogBySid = new Map([
      ['CA-spam', { disposition: 'spam_discarded', source: 'twilio' }],
      ['CA-human', { disposition: 'callback_task_created', source: 'twilio', answered_by: 'human', status: 'completed' }],
    ]);
    const touchedIds = new Set(['l-booked', 'l-replied']);

    const picked = selectUntouchedLeads(leads, { now: NOW, callLogBySid, touchedIds });
    expect(picked.map((l) => l.id)).toEqual(['l-qw', 'l-viewed', 'l-auto', 'l-vm']);

    const alert = composeUntouchedLeadsAlert(picked, NOW);
    expect(alert.spec.action).toBe('4 leads waiting over 24h with no reply');
    expect(alert.detail).toContain('Sam Lawn · website quote');
    expect(alert.detail).toContain('Pat Caller · voicemail');
  });

  test('findTouchedLeadIds respects reopenedAt floor so pre-reopen bookings and quotes do not suppress reopened leads', async () => {
    const leads = [
      { id: 'l-reopen', customer_id: 'c-reopen', estimate_id: 'est-old', phone: '9415550301', first_contact_at: '2026-12-08T12:00:00Z' },
    ];
    const judgeLeadsFn = jest.fn(async () => new Map([
      ['l-reopen', { skip: 'reopened_by_person', reopenedAt: new Date('2026-12-12T12:00:00Z').getTime() }],
    ]));
    const conn = makeFakeConn({
      scheduled_services: () => [{ customer_id: 'c-reopen', created_at: '2026-12-10T12:00:00Z' }],
      estimates: () => [{ id: 'est-old', owner_customer_id: 'c-reopen', sent_at: '2026-12-09T12:00:00Z', handed_off_at: '2026-12-09T12:00:00Z' }],
    });
    const touched = await findTouchedLeadIds(conn, leads, { judgeLeadsFn });
    expect(touched.has('l-reopen')).toBe(false);
  });

  test('findTouchedLeadIds respects verified staff email replies and enforces customer-scoped ownership on shared phones', async () => {
    const leads = [
      { id: 'l-emailed', customer_id: 'c-emailed', phone: '9415550201', email: 'emailed@example.com', first_contact_at: '2026-12-10T12:00:00Z' },
      { id: 'l-shared-uncontacted', customer_id: 'c-shared-a', phone: '9415550202', first_contact_at: '2026-12-10T12:00:00Z' },
      { id: 'l-shared-quoted', customer_id: 'c-shared-b', phone: '9415550202', first_contact_at: '2026-12-10T12:00:00Z' },
    ];
    const judgeLeadsFn = jest.fn(async () => new Map([
      ['l-emailed', { evidenceType: 'staff_email', evidenceId: 'gmail-1', at: new Date('2026-12-10T15:00:00Z') }],
      ['l-shared-uncontacted', { skip: 'shared_phone' }],
      ['l-shared-quoted', { skip: 'shared_phone' }],
    ]));
    const conn = makeFakeConn({
      scheduled_services: () => [],
      estimates: () => [
        { id: 'est-b', owner_customer_id: 'c-shared-b', sent_at: '2026-12-11T12:00:00Z', handed_off_at: '2026-12-11T12:00:00Z' },
      ],
      'call_log as cl': () => [],
      'sms_log as os': () => [],
    });

    const touched = await findTouchedLeadIds(conn, leads, { judgeLeadsFn });
    expect(judgeLeadsFn).toHaveBeenCalledWith(conn, expect.any(Array), { humanOnlyCalls: true, allowPostReopenContact: true });
    expect(touched.has('l-emailed')).toBe(true);
    expect(touched.has('l-shared-quoted')).toBe(true);
    // Shared-phone lead with no customer-owned contact or quote stays untouched!
    expect(touched.has('l-shared-uncontacted')).toBe(false);
  });

  test('runUntouchedLeadsMorningBell keyset-paginates past 200 contacted rows to catch untouched row #201', async () => {
    const page1 = Array.from({ length: PAGE_SIZE }, (_, idx) => ({
      id: `00000000-0000-4000-8000-${String(idx + 1).padStart(12, '0')}`,
      first_name: `Contacted${idx}`,
      last_name: 'Lead',
      phone: `941555${String(1000 + idx).slice(-4)}`,
      customer_id: `c-${idx}`,
      lead_type: 'form_submission',
      first_contact_channel: 'form',
      status: 'contacted',
      first_contact_at: '2026-12-09T12:00:00Z',
      cursor_at: '2026-12-09T12:00:00.000000+00',
    }));
    const page2 = [{
      id: '00000000-0000-4000-8000-000000009999',
      first_name: 'Overlooked',
      last_name: 'Lead',
      phone: '9415559999',
      customer_id: 'c-9999',
      lead_type: 'quote_wizard',
      first_contact_channel: 'website_quote',
      service_interest: 'Recurring Lawn Care',
      status: 'new',
      first_contact_at: '2026-12-10T12:00:00Z',
      cursor_at: '2026-12-10T12:00:00.000000+00',
    }];
    let leadPage = 0;
    const judgeLeadsFn = jest.fn(async (_c, batch) => {
      const m = new Map();
      for (const l of batch) {
        if (l.id === '00000000-0000-4000-8000-000000009999') m.set(l.id, { skip: 'no_contact' });
        else m.set(l.id, { evidenceType: 'staff_sms', evidenceId: 'sms-1', at: new Date('2026-12-10T00:00:00Z') });
      }
      return m;
    });
    const conn = makeFakeConn({
      leads: () => {
        leadPage += 1;
        return leadPage === 1 ? page1 : page2;
      },
      call_log: () => [],
      scheduled_services: () => [],
      estimates: () => [],
      notifications: () => [],
    });
    raiseAdminAlert.mockResolvedValueOnce({ id: 'notif-page-2', suppressed: false });

    const res = await runUntouchedLeadsMorningBell({ now: NOW, conn, calendar: { closed: new Set() }, judgeLeadsFn });
    expect(leadPage).toBe(2);
    expect(res).toEqual({ skipped: false, scanned: PAGE_SIZE + 1, count: 1, alerted: true });
    expect(raiseAdminAlert).toHaveBeenCalledWith(
      'alert',
      expect.objectContaining({ link: '/admin/leads?lead=00000000-0000-4000-8000-000000009999' }),
      expect.objectContaining({ metadata: { untouched_lead_ids: ['00000000-0000-4000-8000-000000009999'] } }),
    );
  });

  test('runUntouchedLeadsMorningBell raises dated bell and retires prior open morning bells', async () => {
    const updates = [];
    const judgeLeadsFn = jest.fn(async () => new Map([['l-1', { skip: 'no_contact' }]]));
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
      scheduled_services: () => [],
      estimates: () => [],
      notifications: (op, state, patch) => {
        if (op === 'update') { updates.push(patch); return 1; }
        return [];
      },
    });
    raiseAdminAlert.mockResolvedValueOnce({ id: 'notif-morning-1', suppressed: false });

    const res = await runUntouchedLeadsMorningBell({ now: NOW, conn, calendar: { closed: new Set() }, judgeLeadsFn });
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
