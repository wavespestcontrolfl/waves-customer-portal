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

  test('preserves inline apartment unit during partial street hydration and refuses unitless or conflicting drafts', async () => {
    const conn = makeFakeConn({
      customer_properties: () => [
        { id: 'prop-apt', address_line1: '100 Main St Apt 204', address_line2: null, city: 'Sarasota', state: 'FL', zip: '34236' },
      ],
    });
    const [hydrated, fullWithoutUnit, splitUnitMatch, conflicted] = await attachVisitPropertyAddresses(conn, [
      { id: 'v-street-only', customer_id: 'cust-u', property_id: 'prop-apt', service_address_line1: '100 Main St', service_address_line2: null, created_at: '2026-12-11T18:00:00Z' },
      { id: 'v-full-no-unit', customer_id: 'cust-u', property_id: 'prop-apt', service_address_line1: '100 Main St', service_address_line2: null, service_address_city: 'Sarasota', service_address_state: 'FL', service_address_zip: '34236', created_at: '2026-12-11T18:00:00Z' },
      { id: 'v-line2-match', customer_id: 'cust-u', property_id: 'prop-apt', service_address_line1: '100 Main St', service_address_line2: '204', created_at: '2026-12-11T18:00:00Z' },
      { id: 'v-wrong-apt', customer_id: 'cust-u', property_id: 'prop-apt', service_address_line1: '100 Main St Apt 305', service_address_line2: null, created_at: '2026-12-11T18:00:00Z' },
    ]);
    expect(visitDisplayAddress(hydrated)).toBe('100 Main St Apt 204, Sarasota, FL 34236');
    expect(visitDisplayAddress(fullWithoutUnit)).toBe('100 Main St Apt 204, Sarasota, FL 34236');
    expect(visitDisplayAddress(splitUnitMatch)).toBe('100 Main St Unit 204, Sarasota, FL 34236');
    expect(bookingMatchesDraft(hydrated, { id: 'd-apt', customer_id: 'cust-u', property_id: null, address: '100 Main St Apt 204, Sarasota, FL 34236' })).toBe(true);
    expect(bookingMatchesDraft(fullWithoutUnit, { id: 'd-apt', customer_id: 'cust-u', property_id: null, address: '100 Main St Apt 204, Sarasota, FL 34236' })).toBe(true);
    expect(bookingMatchesDraft(fullWithoutUnit, { id: 'd-unitless', customer_id: 'cust-u', property_id: null, address: '100 Main St, Sarasota, FL 34236' })).toBe(false);
    expect(bookingMatchesDraft(splitUnitMatch, { id: 'd-apt', customer_id: 'cust-u', property_id: null, address: '100 Main St Apt 204, Sarasota, FL 34236' })).toBe(true);
    expect(bookingMatchesDraft(hydrated, { id: 'd-unitless', customer_id: 'cust-u', property_id: null, address: '100 Main St, Sarasota, FL 34236' })).toBe(false);
    expect(conflicted.cp_address_line1).toBeUndefined();

    // Split building + apartment across address_line1 and address_line2 preserves BOTH components
    const bldgConn = makeFakeConn({
      customer_properties: () => [
        { id: 'prop-bldg', address_line1: '100 Main St Bldg 2', address_line2: 'Apt 4', city: 'Sarasota', state: 'FL', zip: '34236' },
      ],
    });
    const [bldgVisit, bldgNullVisit] = await attachVisitPropertyAddresses(bldgConn, [
      { id: 'v-bldg', customer_id: 'cust-u', property_id: 'prop-bldg', service_address_line1: '100 Main St', service_address_line2: null, created_at: '2026-12-11T18:00:00Z' },
      { id: 'v-bldg-null', customer_id: 'cust-u', property_id: 'prop-bldg', service_address_line1: null, service_address_line2: null, created_at: '2026-12-11T18:00:00Z' },
    ]);
    expect(visitDisplayAddress(bldgVisit)).toBe('100 Main St Bldg 2 Apt 4, Sarasota, FL 34236');
    expect(visitDisplayAddress(bldgNullVisit)).toBe('100 Main St Bldg 2 Apt 4, Sarasota, FL 34236');
    expect(bookingMatchesDraft(bldgNullVisit, { id: 'd-bldg', customer_id: 'cust-u', property_id: null, address: '100 Main St Bldg 2 Apt 4, Sarasota, FL 34236' })).toBe(true);
    expect(bookingMatchesDraft(bldgVisit, { id: 'd-bldg', customer_id: 'cust-u', property_id: null, address: '100 Main St Bldg 2 Apt 4, Sarasota, FL 34236' })).toBe(true);
    expect(bookingMatchesDraft(bldgVisit, { id: 'd-apt-only', customer_id: 'cust-u', property_id: null, address: '100 Main St Apt 4, Sarasota, FL 34236' })).toBe(false);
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
    expect(predicate).toContain("intake_sms.message_type IN ('auto_reply', 'voicemail_quote_link', 'missed_call_text_back')");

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

  test('classifies createdLead:true and duplicate quote_wizard new_lead bells while leaving follow-up drafts untouched', () => {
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
    expect(classify(duplicateBell)?.key).toBe('duplicate_quote_wizard_lead');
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
