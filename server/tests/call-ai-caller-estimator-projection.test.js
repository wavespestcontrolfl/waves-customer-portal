'use strict';

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../models/db', () => jest.fn());

const db = require('../models/db');
const {
  classifyLane,
  LANES,
  resolveDraftCustomerPhone,
  _private: {
    resolveDraftCustomerName,
    resolveDraftCustomerEmail,
    resolveDraftCustomerId,
  },
} = require('../services/estimator-engine/draft-builder');
const {
  buildCallContext,
  _private: {
    resolveCallRelayContext,
    resolveExtractionEmailLc,
  },
} = require('../services/estimator-engine/context-builder');
const { SQFT_SOURCES } = require('../services/estimator-engine/source-arbitration');
const { AI_CALLER_REVIEW_WARNING } = require('../services/call-ai-caller');

function mockKnexBuilder(resolveRows) {
  const chain = {
    select: jest.fn(() => chain),
    where: jest.fn(() => chain),
    whereNull: jest.fn(() => chain),
    whereNotNull: jest.fn(() => chain),
    whereIn: jest.fn(() => chain),
    whereRaw: jest.fn(() => chain),
    orWhere: jest.fn(() => chain),
    modify: jest.fn((fn) => { fn(chain); return chain; }),
    orderBy: jest.fn(() => chain),
    limit: jest.fn(() => chain),
    first: jest.fn(async () => {
      const rows = await resolveRows();
      return Array.isArray(rows) ? (rows[0] || null) : rows;
    }),
    then: (resolve, reject) => Promise.resolve(resolveRows()).then(resolve, reject),
  };
  return chain;
}

describe('PR 2/2 — Estimator AI-relay draft projection & YELLOW review', () => {
  test('resolveDraftCustomerPhone strips toll-free numbers and projects homeowner phone on AI-relay calls', () => {
    const relayCtx = {
      phone: '+18555550192',
      aiCallerRelay: { detected: true, homeowner: { phone: '+19415550141' } },
      leadIsForThisCall: false,
      lead: { phone: '+19415550999' },
    };
    expect(resolveDraftCustomerPhone({ customer_phone: '+18555550192' }, relayCtx)).toBe('+19415550141');

    // Without homeowner phone, only a lead verified for THIS call may supply the phone.
    const noHwSameLead = {
      phone: '+18555550192',
      aiCallerRelay: { detected: true, homeowner: null },
      leadIsForThisCall: true,
      lead: { phone: '+19415550142' },
    };
    expect(resolveDraftCustomerPhone({ customer_phone: '+19415550188' }, noHwSameLead)).toBe('+19415550142');

    const noHwStaleLead = {
      ...noHwSameLead,
      leadIsForThisCall: false,
    };
    expect(resolveDraftCustomerPhone({ customer_phone: '+19415550188' }, noHwStaleLead)).toBeNull();

    // Non-relay toll-free callers never get a toll-free customer_phone.
    expect(resolveDraftCustomerPhone({ customer_phone: '+18005550199' }, { phone: '+18555550192' })).toBeNull();
    expect(resolveDraftCustomerPhone({ customer_phone: '+19415550143' }, { phone: '+18555550192' })).toBe('+19415550143');
  });

  test('resolveDraftCustomerName/Email/Id never leak bot name or linked customer onto AI-relay drafts', () => {
    const relayBase = {
      aiCallerRelay: { detected: true, homeowner: { full_name: 'Jordan Sample' } },
      customer: { id: 'cust-1', email: 'other@example.com' },
      customerPhoneAmbiguous: false,
      leadIsForThisCall: true,
      lead: { first_name: 'Lead', last_name: 'Name', email: 'jordan@example.com' },
    };
    expect(resolveDraftCustomerName({ customer_name: 'Gemini' }, relayBase)).toBe('Jordan Sample');
    expect(resolveDraftCustomerEmail(relayBase)).toBe('jordan@example.com');
    expect(resolveDraftCustomerId(relayBase)).toBeNull();

    // Unnamed relay must NOT fall back to composer's bot name ("Gemini") or stale lead.
    const unnamedRelay = {
      aiCallerRelay: { detected: true, homeowner: null },
      customer: { id: 'cust-1', email: 'other@example.com' },
      customerPhoneAmbiguous: false,
      leadIsForThisCall: false,
      lead: { first_name: 'Stale', last_name: 'Lead', email: 'stale@example.com' },
    };
    expect(resolveDraftCustomerName({ customer_name: 'Gemini' }, unnamedRelay)).toBe('AI assistant call (see transcript)');
    expect(resolveDraftCustomerName({}, { ...unnamedRelay, aiCallerRelay: { detected: true, assistant: 'referral_partner', homeowner: null } })).toBe('Referral partner call (see transcript)');
    expect(resolveDraftCustomerEmail(unnamedRelay)).toBeNull();
    expect(resolveDraftCustomerId(unnamedRelay)).toBeNull();
  });

  test('classifyLane forces YELLOW with AI_CALLER_REVIEW_WARNING on AI-relay calls', () => {
    const intent = {
      decision: 'draft',
      confidence: 'high',
      address: '100 Example Ln, Sarasota, FL 34240',
      services: { pest: { frequency: 'quarterly' } },
      is_commercial: false,
      category: 'RESIDENTIAL',
      constraint_flags: [],
      uncertainties: [],
      evidence: [{ speaker: 'caller', quote: 'quarterly pest control', decision: 'pest' }],
      customer_phone: '+19415550141',
    };
    const res = classifyLane({
      intent,
      propertyFacts: {
        home: { value: 2100, source: SQFT_SOURCES.COUNTY_ASSESSED, rejected: [] },
        lot: { value: 7500, source: SQFT_SOURCES.COUNTY_ASSESSED, rejected: [] },
      },
      engineResult: { summary: {}, lineItems: [{ service: 'pest_control', monthly: 38, annual: 456 }] },
      totals: { monthly: 38, annual: 456, oneTime: 0 },
      comps: { samples: 0, insufficient: true },
      calibration: [],
      context: {
        phone: '+19415550141',
        extractionSource: 'enriched',
        transcript: 'quarterly pest control',
        smsThread: [],
        aiCallerRelay: { detected: true, assistant: 'google_gemini' },
      },
    });
    expect(res.lane).toBe(LANES.YELLOW);
    expect(res.reasons).toContain(AI_CALLER_REVIEW_WARNING);
  });
});

describe('PR 2/2 — Estimator context-builder AI-relay isolation & existing-customer guard', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test('resolveCallRelayContext ignores outbound-api calls and strips bot ANI on inbound AI relays', () => {
    const transcript = "Staff: Waves Pest Control.\nCaller: Hi, I'm Gemini, Google's AI assistant calling on behalf of Taylor Test. Phone is 941-555-0155.";
    const outboundRes = resolveCallRelayContext(
      { direction: 'outbound-api', from_phone: '+19412975749', to_phone: '+19415550155', transcription: transcript },
      {},
      'enriched',
      '+19415550155',
    );
    expect(outboundRes.aiCallerRelay.detected).toBe(false);
    expect(outboundRes.phone).toBe('+19415550155');

    const inboundRes = resolveCallRelayContext(
      {
        direction: 'inbound',
        from_phone: '+18555550192',
        to_phone: '+19412975749',
        transcription: transcript,
        ai_extraction: {},
      },
      { secondary_contact: { first_name: 'Taylor', last_name: 'Test', phone_e164: '+19415550155', email: 'taylor@example.com' } },
      'enriched',
      '+18555550192',
    );
    expect(inboundRes.aiCallerRelay.detected).toBe(true);
    expect(inboundRes.callerPhoneTollFree).toBe(true);
    expect(inboundRes.phone).toBe('+19415550155');
    expect(resolveExtractionEmailLc({}, 'enriched', inboundRes.aiCallerRelay)).toBe('taylor@example.com');
  });

  test('buildCallContext fails closed when an AI-relay homeowner phone matches a live customer', async () => {
    const relayCall = {
      id: 'call-relay-1',
      twilio_call_sid: 'CA_RELAY_1',
      direction: 'inbound',
      from_phone: '+18555550192',
      to_phone: '+19412975749',
      customer_id: 'bot-customer-id',
      created_at: '2026-12-19T10:00:00Z',
      transcription: "Staff: Waves Pest Control, how can I help?\nCaller: Hi, I'm Gemini, Google's AI assistant calling for Morgan Sample at 100 Example Ln, phone 941-555-0166.",
      v2_extraction_status: 'valid',
      ai_extraction_enriched: {
        caller: { first_name: 'Gemini' },
        secondary_contact: { first_name: 'Morgan', last_name: 'Sample', phone_e164: '+19415550166' },
        property: { service_address: { street_line_1: '100 Example Ln', postal_code: '34240' } },
      },
      metadata: {},
    };
    db.mockImplementation((table) => {
      if (table === 'call_log') return mockKnexBuilder(() => [relayCall]);
      if (table === 'customers') return mockKnexBuilder(() => [{ id: 'live-cust-1' }]);
      return mockKnexBuilder(() => []);
    });

    const ctx = await buildCallContext('call-relay-1');
    expect(ctx.error).toBe('email_matches_existing_customer');
  });

  test('buildCallContext fails closed when an AI-relay stated address matches a live customer', async () => {
    const relayCall = {
      id: 'call-relay-2',
      twilio_call_sid: 'CA_RELAY_2',
      direction: 'inbound',
      from_phone: '+13195550194',
      to_phone: '+19412975749',
      created_at: '2026-12-19T10:00:00Z',
      transcription: 'Staff: Waves Pest Control.\nCaller: Hi, I am a virtual assistant calling on behalf of Casey Sample for 500 Palm Way Sarasota 34240.',
      v2_extraction_status: 'valid',
      ai_extraction_enriched: {
        caller: { first_name: 'Muse' },
        secondary_contact: { first_name: 'Casey', last_name: 'Sample' },
        property: { service_address: { street_line_1: '500 Palm Way', postal_code: '34240' } },
      },
      metadata: {},
    };
    db.mockImplementation((table) => {
      if (table === 'call_log') return mockKnexBuilder(() => [relayCall]);
      if (table === 'customers') return mockKnexBuilder(() => [{ id: 'live-cust-2', address_line1: '500 Palm Way' }]);
      return mockKnexBuilder(() => []);
    });

    const ctx = await buildCallContext('call-relay-2');
    expect(ctx.error).toBe('email_matches_existing_customer');
  });

  test('buildCallContext isolates history and never unlocks existing-customer pricing on a clean AI-relay call', async () => {
    const relayCall = {
      id: 'call-relay-3',
      twilio_call_sid: 'CA_RELAY_3',
      direction: 'inbound',
      from_phone: '+18555550192',
      to_phone: '+19412975749',
      customer_id: 'stale-bot-cust',
      created_at: '2026-12-19T10:00:00Z',
      transcription: "Staff: Waves Pest Control.\nCaller: Hi, I'm Gemini, Google's AI assistant calling for Jamie Sample about lawn care at 700 Oak Ct, phone 941-555-0177.",
      v2_extraction_status: 'valid',
      ai_extraction_enriched: {
        caller: { first_name: 'Gemini' },
        secondary_contact: { first_name: 'Jamie', last_name: 'Sample', phone_e164: '+19415550177' },
        property: { service_address: { street_line_1: '700 Oak Ct', postal_code: '34240' } },
      },
      metadata: {},
    };
    const queriedTables = [];
    db.mockImplementation((table) => {
      queriedTables.push(table);
      if (table === 'call_log') return mockKnexBuilder(() => [relayCall]);
      return mockKnexBuilder(() => []);
    });

    const ctx = await buildCallContext('call-relay-3');
    expect(ctx.error).toBeUndefined();
    expect(ctx.aiCallerRelay.detected).toBe(true);
    expect(ctx.phone).toBe('+19415550177');
    expect(ctx.customer).toBeNull();
    expect(ctx.isExistingCustomer).toBe(false);
    expect(ctx.smsThread).toEqual([]);
    expect(ctx.priorEstimates).toEqual([]);
    expect(queriedTables).not.toContain('sms_log');
    expect(queriedTables).not.toContain('estimates');
  });

  test('resolveExtractionEmailLc checks homeowner email before assistant caller.email and buildCallContext fails closed on homeowner email match', async () => {
    const emailLc = resolveExtractionEmailLc(
      { caller: { email: 'assistant@example.com' }, secondary_contact: { email: 'homeowner@example.com' } },
      'enriched',
      { detected: true, homeowner: { email: 'homeowner@example.com' } },
    );
    expect(emailLc).toBe('homeowner@example.com');

    const relayCall = {
      id: 'call-relay-email-1',
      twilio_call_sid: 'CA_RELAY_E1',
      direction: 'inbound',
      from_phone: '+13195550194',
      to_phone: '+19412975749',
      created_at: '2026-12-19T10:00:00Z',
      transcription: "Staff: Waves Pest Control.\nCaller: Hi, I'm a virtual assistant calling on behalf of Pat Sample. Email is homeowner@example.com.",
      v2_extraction_status: 'valid',
      ai_extraction_enriched: {
        caller: { first_name: 'Muse', email: 'assistant@example.com' },
        secondary_contact: { first_name: 'Pat', last_name: 'Sample', email: 'homeowner@example.com' },
        property: {},
      },
      metadata: {},
    };
    const seenBindings = [];
    db.mockImplementation((table) => {
      if (table === 'call_log') return mockKnexBuilder(() => [relayCall]);
      if (table === 'customers') {
        const chain = mockKnexBuilder(() => [{ id: 'live-cust-email-1' }]);
        chain.whereRaw = jest.fn((sql, bindings) => { seenBindings.push({ sql, bindings }); return chain; });
        return chain;
      }
      return mockKnexBuilder(() => []);
    });

    const ctx = await buildCallContext('call-relay-email-1');
    expect(ctx.error).toBe('email_matches_existing_customer');
    expect(seenBindings.some((b) => Array.isArray(b.bindings) && b.bindings.includes('homeowner@example.com'))).toBe(true);
  });

  test('address conflict check uses exact house-number boundary and does not cap candidates at 20', async () => {
    const relayCall = {
      id: 'call-relay-addr-25',
      twilio_call_sid: 'CA_RELAY_A25',
      direction: 'inbound',
      from_phone: '+13195550194',
      to_phone: '+19412975749',
      created_at: '2026-12-19T10:00:00Z',
      transcription: "Staff: Waves Pest Control.\nCaller: Hi, I'm a virtual assistant calling on behalf of Riley Sample for 10 Oak Ln.",
      v2_extraction_status: 'valid',
      ai_extraction_enriched: {
        caller: { first_name: 'Muse' },
        secondary_contact: { first_name: 'Riley', last_name: 'Sample' },
        property: { service_address: { street_line_1: '10 Oak Ln' } },
      },
      metadata: {},
    };
    const twentyFiveCandidates = Array.from({ length: 24 }, (_, i) => ({ id: `other-${i}`, address_line1: `10 Pine Rd ${i}` }));
    twentyFiveCandidates.push({ id: 'live-cust-25', address_line1: '10 Oak Ln' });
    let limitCalled = false;
    let regexPattern = null;
    db.mockImplementation((table) => {
      if (table === 'call_log') return mockKnexBuilder(() => [relayCall]);
      if (table === 'customers') {
        const chain = mockKnexBuilder(() => twentyFiveCandidates);
        chain.limit = jest.fn(() => { limitCalled = true; return chain; });
        chain.whereRaw = jest.fn((sql, bindings) => {
          if (sql.includes('~')) regexPattern = bindings[0];
          return chain;
        });
        return chain;
      }
      return mockKnexBuilder(() => []);
    });

    const ctx = await buildCallContext('call-relay-addr-25');
    expect(ctx.error).toBe('email_matches_existing_customer');
    expect(limitCalled).toBe(false);
    expect(regexPattern).toBe('(^|[^a-z0-9])10([^a-z0-9]|$)');
  });

  test('address conflict check distinguishes explicitly different units while still catching same unit in alternate format', async () => {
    const makeUnitCall = (id, street2) => ({
      id,
      twilio_call_sid: `CA_${id}`,
      direction: 'inbound',
      from_phone: '+13195550194',
      to_phone: '+19412975749',
      created_at: '2026-12-19T10:00:00Z',
      transcription: `Staff: Waves Pest Control.\nCaller: Hi, I'm a virtual assistant calling on behalf of Sam Sample for 100 Example Ln ${street2}.`,
      v2_extraction_status: 'valid',
      ai_extraction_enriched: {
        caller: { first_name: 'Muse' },
        secondary_contact: { first_name: 'Sam', last_name: 'Sample' },
        property: { service_address: { street_line_1: '100 Example Ln', street_line_2: street2 } },
      },
      metadata: {},
    });

    db.mockImplementation((table) => {
      if (table === 'call_log') return mockKnexBuilder(() => [makeUnitCall('call-unit-diff', 'Apt 2')]);
      if (table === 'customers') return mockKnexBuilder(() => [{ id: 'live-apt-1', address_line1: '100 Example Ln', address_line2: 'Apt 1' }]);
      return mockKnexBuilder(() => []);
    });
    const diffUnitCtx = await buildCallContext('call-unit-diff');
    expect(diffUnitCtx.error).toBeUndefined();
    expect(diffUnitCtx.aiCallerRelay.detected).toBe(true);

    db.mockImplementation((table) => {
      if (table === 'call_log') return mockKnexBuilder(() => [makeUnitCall('call-unit-same', 'Unit 1')]);
      if (table === 'customers') return mockKnexBuilder(() => [{ id: 'live-apt-1', address_line1: '100 Example Ln, Apt 1', address_line2: null }]);
      return mockKnexBuilder(() => []);
    });
    const sameUnitCtx = await buildCallContext('call-unit-same');
    expect(sameUnitCtx.error).toBe('email_matches_existing_customer');
  });

  test('address conflict check canonicalizes directionals (East vs E) via sameStreetAddress', async () => {
    const relayCall = {
      id: 'call-dir-east',
      twilio_call_sid: 'CA_DIR_E',
      direction: 'inbound',
      from_phone: '+13195550194',
      to_phone: '+19412975749',
      created_at: '2026-12-19T10:00:00Z',
      transcription: "Staff: Waves Pest Control.\nCaller: Hi, I'm a virtual assistant calling on behalf of Alex Sample for 100 Example Ave East.",
      v2_extraction_status: 'valid',
      ai_extraction_enriched: {
        caller: { first_name: 'Muse' },
        secondary_contact: { first_name: 'Alex', last_name: 'Sample' },
        property: { service_address: { street_line_1: '100 Example Ave East' } },
      },
      metadata: {},
    };
    db.mockImplementation((table) => {
      if (table === 'call_log') return mockKnexBuilder(() => [relayCall]);
      if (table === 'customers') return mockKnexBuilder(() => [{ id: 'live-dir-1', address_line1: '100 Example Ave E', address_line2: null }]);
      return mockKnexBuilder(() => []);
    });

    const ctx = await buildCallContext('call-dir-east');
    expect(ctx.error).toBe('email_matches_existing_customer');
  });

  test('buildCallContext fails closed when staff explicitly linked a relay call to a live customer via customer_link_override', async () => {
    const relayCall = {
      id: 'call-op-link-1',
      twilio_call_sid: 'CA_OP_LINK_1',
      direction: 'inbound',
      from_phone: '+13195550194',
      to_phone: '+19412975749',
      customer_id: 'live-op-cust-1',
      created_at: '2026-12-19T10:00:00Z',
      transcription: "Staff: Waves Pest Control.\nCaller: Hi, I'm a virtual assistant calling about lawn care.",
      v2_extraction_status: 'valid',
      ai_extraction_enriched: {
        caller: { first_name: 'Muse' },
        property: {},
      },
      metadata: { customer_link_override: { customer_id: 'live-op-cust-1', linked_at: '2026-12-19T11:00:00Z' } },
    };
    db.mockImplementation((table) => {
      if (table === 'call_log') return mockKnexBuilder(() => [relayCall]);
      if (table === 'customers') return mockKnexBuilder(() => [{ id: 'live-op-cust-1' }]);
      return mockKnexBuilder(() => []);
    });

    const ctx = await buildCallContext('call-op-link-1');
    expect(ctx.error).toBe('email_matches_existing_customer');
  });
});
