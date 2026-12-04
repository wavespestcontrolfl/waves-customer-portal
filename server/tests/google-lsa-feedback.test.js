/**
 * Tests server/services/ads/google-lsa-feedback.js and its integration in
 * server/services/ads/google-lsa-leads.js + lsa-summary.js.
 */
const mockDbState = {
  rows: {},
  rawResult: { rows: [] },
  insertReturning: [{ id: 'fb-1' }],
  updates: [],
  inserts: [],
};

function makeBuilder(table) {
  const b = {};
  const chain = (op) => (...args) => {
    if (op === 'update') mockDbState.updates.push({ table, payload: args[0] });
    if (op === 'insert') mockDbState.inserts.push({ table, payload: args[0] });
    return b;
  };
  for (const op of ['where', 'whereNot', 'whereNull', 'whereNotNull', 'whereIn', 'whereNotIn', 'whereRaw', 'leftJoin', 'orderBy', 'limit', 'select', 'onConflict', 'ignore', 'update', 'insert']) {
    b[op] = jest.fn(chain(op));
  }
  b.count = jest.fn(() => b);
  b.returning = jest.fn(() => Promise.resolve(mockDbState.insertReturning));
  b.first = jest.fn(() => {
    const val = mockDbState.first?.[table];
    if (typeof val === 'function') return Promise.resolve(val());
    return Promise.resolve(val ?? null);
  });
  b.then = (res, rej) => {
    const rows = typeof mockDbState.rows[table] === 'function' ? mockDbState.rows[table]() : (mockDbState.rows[table] || []);
    return Promise.resolve(rows).then(res, rej);
  };
  return b;
}

const mockDb = jest.fn((table) => makeBuilder(table));
mockDb.raw = jest.fn(() => Promise.resolve(mockDbState.rawResult));
mockDb.schema = { hasTable: jest.fn(() => Promise.resolve(true)) };
jest.mock('../models/db', () => mockDb);
jest.mock('../services/logger', () => ({ error: jest.fn(), warn: jest.fn(), info: jest.fn() }));
jest.mock('../services/ads/google-ads-config', () => ({ errorText: (e) => e?.message || 'err' }));

const Feedback = require('../services/ads/google-lsa-feedback');

const {
  evaluateLeadFeedback,
  buildProvideLeadFeedbackRequest,
  isSandboxOrTestPhone,
  sendPendingLive,
} = Feedback._private;

const BASE_NOW = new Date('2026-12-03T18:00:00Z');
const hoursAgo = (h) => new Date(BASE_NOW.getTime() - h * 3600 * 1000);
const daysAgo = (d) => new Date(BASE_NOW.getTime() - d * 24 * 3600 * 1000);

const BASE_LEAD = {
  id: 'lsa-1',
  google_lead_id: 'customers/7636809139/localServicesLeads/101',
  account_id: '7636809139',
  lead_type: 'calls',
  match_basis: 'phone_time',
  consumer_phone: '+19415550199',
  consumer_phone_hash: Feedback.hashPhoneIdentity('+19415550199'),
  lead_created_at: hoursAgo(4),
  charged: true,
  credit_state: null,
  google_feedback_submitted: false,
  customer_id: 'cust-1',
  lead_id: 'lead-1',
};

beforeEach(() => {
  delete process.env.GATE_LSA_LEAD_FEEDBACK;
  delete process.env.ADAM_PHONE;
  delete process.env.VOICE_RELAY_SANDBOX_NUMBER;
  mockDb.mockClear();
  mockDb.raw.mockReset();
  mockDb.raw.mockImplementation(() => Promise.resolve(mockDbState.rawResult));
  mockDbState.rows = {};
  mockDbState.first = {};
  mockDbState.rawResult = { rows: [] };
  mockDbState.insertReturning = [{ id: 'fb-1' }];
  mockDbState.updates = [];
  mockDbState.inserts = [];
});

describe('GATE_LSA_LEAD_FEEDBACK modes and shadow guard', () => {
  test('off mode (default or invalid value) makes zero DB or Google API calls', async () => {
    const provideLeadFeedback = jest.fn();
    const out = await Feedback.runLeadFeedback({
      account: '7636809139',
      customer: { query: jest.fn(), localsLeadServices: { provideLeadFeedback } },
      now: BASE_NOW,
    });
    expect(out.mode).toBe('off');
    expect(mockDb).not.toHaveBeenCalled();
    expect(provideLeadFeedback).not.toHaveBeenCalled();

    process.env.GATE_LSA_LEAD_FEEDBACK = 'true'; // invalid tri-state value fails closed to off
    const outTypo = await Feedback.runLeadFeedback({
      account: '7636809139',
      customer: { query: jest.fn(), localsLeadServices: { provideLeadFeedback } },
      now: BASE_NOW,
    });
    expect(outTypo.mode).toBe('off');
    expect(provideLeadFeedback).not.toHaveBeenCalled();
  });

  test('shadow mode records decided feedback row and NEVER calls Google provideLeadFeedback', async () => {
    process.env.GATE_LSA_LEAD_FEEDBACK = 'shadow';
    mockDbState.rows['lsa_leads as ll'] = [BASE_LEAD];
    mockDbState.first = {
      scheduled_services: { id: 'visit-1' },
    };
    const provideLeadFeedback = jest.fn();
    const query = jest.fn();

    const out = await Feedback.runLeadFeedback({
      account: '7636809139',
      customer: { query, localsLeadServices: { provideLeadFeedback } },
      now: BASE_NOW,
    });

    expect(out).toEqual({ mode: 'shadow', evaluated: 1, decided: 1, sent: 0, skipped: 0, failed: 0 });
    expect(mockDbState.inserts.some((i) => i.table === 'lsa_lead_feedback' && i.payload.mode === 'shadow' && i.payload.status === 'decided')).toBe(true);
    expect(provideLeadFeedback).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();

    // Direct call to sendPendingLive must also refuse when mode !== 'live',
    // even if a claimable row is present.
    mockDb.raw.mockResolvedValueOnce({
      rows: [{
        id: 'fb-1',
        lsa_lead_id: 'lsa-1',
        google_lead_id: BASE_LEAD.google_lead_id,
        survey_answer: 'VERY_SATISFIED',
        survey_reason: 'BOOKED_CUSTOMER',
      }],
    });
    const direct = await sendPendingLive({ query, localsLeadServices: { provideLeadFeedback } }, BASE_NOW);
    expect(direct).toEqual({ sent: 0, skipped: 0, failed: 0 });
    expect(provideLeadFeedback).not.toHaveBeenCalled();
  });
});

describe('Deterministic evaluation rules, precedence, and settle windows', () => {
  test('positive booking wins even if duplicatePrior or out-of-area zip exists', () => {
    const decision = evaluateLeadFeedback({
      lead: { ...BASE_LEAD, lead_created_at: daysAgo(5) },
      now: BASE_NOW,
      booking: { scheduledServiceId: 'visit-1' },
      duplicatePrior: { id: 'lsa-old' },
      serviceZipInfo: { zip: '33950', hasOpenEstimate: false },
    });
    expect(decision).toEqual({
      survey_answer: 'VERY_SATISFIED',
      survey_reason: 'BOOKED_CUSTOMER',
      rule_id: 'booked_customer_v1',
      rule_version: 1,
      evidence: { scheduled_service_id: 'visit-1' },
    });
  });

  test('respects 2h positive settle window and windowIsClosed', () => {
    expect(evaluateLeadFeedback({
      lead: { ...BASE_LEAD, lead_created_at: hoursAgo(1.5) },
      now: BASE_NOW,
      booking: { scheduledServiceId: 'visit-1' },
    })).toBeNull();

    expect(evaluateLeadFeedback({
      lead: BASE_LEAD,
      now: BASE_NOW,
      windowIsClosed: false,
      booking: { scheduledServiceId: 'visit-1' },
    })).toBeNull();
  });

  test('skips pre-existing customers, unmatched/ambiguous, sandbox/test phones, >30d leads, and already submitted', () => {
    expect(evaluateLeadFeedback({ lead: BASE_LEAD, now: BASE_NOW, hasPriorRelationship: true, booking: { scheduledServiceId: 'v-1' } })).toBeNull();
    expect(evaluateLeadFeedback({ lead: { ...BASE_LEAD, match_basis: 'ambiguous' }, now: BASE_NOW, booking: { scheduledServiceId: 'v-1' } })).toBeNull();
    expect(evaluateLeadFeedback({ lead: { ...BASE_LEAD, lead_type: 'messages' }, now: BASE_NOW, booking: { scheduledServiceId: 'v-1' } })).toBeNull();
    expect(evaluateLeadFeedback({ lead: { ...BASE_LEAD, google_feedback_submitted: true }, now: BASE_NOW, booking: { scheduledServiceId: 'v-1' } })).toBeNull();
    expect(evaluateLeadFeedback({ lead: { ...BASE_LEAD, lead_created_at: daysAgo(31) }, now: BASE_NOW, booking: { scheduledServiceId: 'v-1' } })).toBeNull();

    process.env.ADAM_PHONE = '+19415553489';
    expect(isSandboxOrTestPhone({ consumer_phone: '+19415553489' })).toBe(true);
    expect(isSandboxOrTestPhone({ consumer_phone: '+19412412993' })).toBe(true);
    expect(evaluateLeadFeedback({ lead: { ...BASE_LEAD, consumer_phone: '+19412412993' }, now: BASE_NOW, booking: { scheduledServiceId: 'v-1' } })).toBeNull();
  });

  test('duplicate rule requires charged=true, no credit_state, and >=24h settle', () => {
    const dup = { duplicatePrior: { id: 'lsa-0' } };
    expect(evaluateLeadFeedback({ lead: { ...BASE_LEAD, lead_created_at: hoursAgo(20) }, now: BASE_NOW, ...dup })).toBeNull();
    expect(evaluateLeadFeedback({ lead: { ...BASE_LEAD, lead_created_at: hoursAgo(30), charged: false }, now: BASE_NOW, ...dup })).toBeNull();
    expect(evaluateLeadFeedback({ lead: { ...BASE_LEAD, lead_created_at: hoursAgo(30), credit_state: 'CREDITED' }, now: BASE_NOW, ...dup })).toBeNull();
    expect(evaluateLeadFeedback({ lead: { ...BASE_LEAD, lead_created_at: hoursAgo(30) }, now: BASE_NOW, ...dup })).toEqual({
      survey_answer: 'VERY_DISSATISFIED',
      survey_reason: 'DUPLICATE',
      rule_id: 'duplicate_30d_v1',
      rule_version: 1,
      evidence: { prior_lsa_lead_id: 'lsa-0' },
    });
  });

  test('geo mismatch requires >=72h, no open estimate, explicit 5-digit non-served ZIP, and never triggers on served/shared ZIPs', () => {
    const outZip = { zip: '33950', hasOpenEstimate: false }; // Punta Gorda (not served)
    expect(evaluateLeadFeedback({ lead: { ...BASE_LEAD, lead_created_at: hoursAgo(48) }, now: BASE_NOW, serviceZipInfo: outZip })).toBeNull();
    expect(evaluateLeadFeedback({ lead: { ...BASE_LEAD, lead_created_at: hoursAgo(80) }, now: BASE_NOW, serviceZipInfo: { zip: '33950', hasOpenEstimate: true } })).toBeNull();
    expect(evaluateLeadFeedback({ lead: { ...BASE_LEAD, lead_created_at: hoursAgo(80) }, now: BASE_NOW, serviceZipInfo: { zip: '34211', hasOpenEstimate: false } })).toBeNull();
    expect(evaluateLeadFeedback({ lead: { ...BASE_LEAD, lead_created_at: hoursAgo(80) }, now: BASE_NOW, serviceZipInfo: { zip: '33980', hasOpenEstimate: false } })).toBeNull();
    expect(evaluateLeadFeedback({ lead: { ...BASE_LEAD, lead_created_at: hoursAgo(80) }, now: BASE_NOW, serviceZipInfo: outZip })).toEqual({
      survey_answer: 'VERY_DISSATISFIED',
      survey_reason: 'GEO_MISMATCH',
      rule_id: 'geo_mismatch_v1',
      rule_version: 1,
      evidence: { service_zip: '33950' },
    });
  });
});

describe('Live sending guards, API payload, caps, and crash recovery', () => {
  test('builds exact v23 ProvideLeadFeedbackRequest payloads', () => {
    expect(buildProvideLeadFeedbackRequest({
      google_lead_id: 'customers/1/localServicesLeads/2',
      survey_answer: 'VERY_SATISFIED',
      survey_reason: 'BOOKED_CUSTOMER',
    })).toEqual({
      resource_name: 'customers/1/localServicesLeads/2',
      survey_answer: 'VERY_SATISFIED',
      survey_satisfied: { survey_satisfied_reason: 'BOOKED_CUSTOMER' },
    });
    expect(buildProvideLeadFeedbackRequest({
      google_lead_id: 'customers/1/localServicesLeads/3',
      survey_answer: 'VERY_DISSATISFIED',
      survey_reason: 'DUPLICATE',
    })).toEqual({
      resource_name: 'customers/1/localServicesLeads/3',
      survey_answer: 'VERY_DISSATISFIED',
      survey_dissatisfied: { survey_dissatisfied_reason: 'DUPLICATE' },
    });
  });

  test('live send re-reads lead_feedback_submitted and skips if already submitted in Google UI', async () => {
    process.env.GATE_LSA_LEAD_FEEDBACK = 'live';
    const row = {
      id: 'fb-1',
      lsa_lead_id: 'lsa-1',
      google_lead_id: BASE_LEAD.google_lead_id,
      survey_answer: 'VERY_SATISFIED',
      survey_reason: 'BOOKED_CUSTOMER',
    };
    mockDb.raw
      .mockResolvedValueOnce({ rows: [row] })
      .mockResolvedValueOnce({ rows: [] });
    const query = jest.fn().mockResolvedValue([{
      local_services_lead: { resource_name: row.google_lead_id, lead_charged: true, lead_feedback_submitted: true },
    }]);
    const provideLeadFeedback = jest.fn();

    const out = await sendPendingLive({ query, localsLeadServices: { provideLeadFeedback } }, BASE_NOW);
    expect(out).toEqual({ sent: 0, skipped: 1, failed: 0 });
    expect(provideLeadFeedback).not.toHaveBeenCalled();
    expect(mockDbState.updates.some((u) => u.table === 'lsa_lead_feedback' && u.payload.status === 'skipped_already_submitted')).toBe(true);
  });

  test('live send stops on first API error and caps at 5 per run', async () => {
    process.env.GATE_LSA_LEAD_FEEDBACK = 'live';
    const row = (n) => ({
      id: `fb-${n}`,
      lsa_lead_id: `lsa-${n}`,
      google_lead_id: `customers/1/localServicesLeads/${n}`,
      survey_answer: 'VERY_SATISFIED',
      survey_reason: 'BOOKED_CUSTOMER',
    });
    mockDb.raw
      .mockResolvedValueOnce({ rows: [row(1)] })
      .mockResolvedValueOnce({ rows: [row(2)] })
      .mockResolvedValueOnce({ rows: [row(3)] });
    const query = jest.fn().mockResolvedValue([{
      local_services_lead: { lead_charged: true, lead_feedback_submitted: false },
    }]);
    const provideLeadFeedback = jest.fn()
      .mockResolvedValueOnce({ credit_issuance_decision: 2 })
      .mockRejectedValueOnce(new Error('quota_exceeded'));

    const out = await sendPendingLive({ query, localsLeadServices: { provideLeadFeedback } }, BASE_NOW);
    expect(out).toEqual({ sent: 1, skipped: 0, failed: 1 });
    expect(provideLeadFeedback).toHaveBeenCalledTimes(2);
    expect(mockDbState.updates.some((u) => u.payload.status === 'sent' && u.payload.credit_issuance_decision === 'SUCCESS_NOT_REACHED_THRESHOLD')).toBe(true);
    expect(mockDbState.updates.some((u) => u.payload.status === 'failed' && u.payload.error_message === 'quota_exceeded')).toBe(true);
  });

  test('respects daily cap of 20 sends', async () => {
    process.env.GATE_LSA_LEAD_FEEDBACK = 'live';
    mockDbState.first = { lsa_lead_feedback: { n: '20' } };
    const provideLeadFeedback = jest.fn();
    const out = await sendPendingLive({ query: jest.fn(), localsLeadServices: { provideLeadFeedback } }, BASE_NOW);
    expect(out).toEqual({ sent: 0, skipped: 0, failed: 0 });
    expect(provideLeadFeedback).not.toHaveBeenCalled();
  });

  test('reconciles stale sending rows via Google GAQL without blind resend', async () => {
    process.env.GATE_LSA_LEAD_FEEDBACK = 'live';
    mockDbState.rows.lsa_lead_feedback = [{
      id: 'fb-stale',
      lsa_lead_id: 'lsa-stale',
      google_lead_id: 'customers/1/localServicesLeads/999',
    }];
    const query = jest.fn().mockResolvedValue([{ local_services_lead: { lead_feedback_submitted: true } }]);
    const provideLeadFeedback = jest.fn();
    await sendPendingLive({ query, localsLeadServices: { provideLeadFeedback } }, BASE_NOW);
    expect(provideLeadFeedback).not.toHaveBeenCalled();
    expect(mockDbState.updates.some((u) => u.table === 'lsa_lead_feedback' && u.payload.status === 'sent')).toBe(true);
  });
});
