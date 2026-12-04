/**
 * Tests server/services/ads/google-lsa-feedback.js and its integration in
 * server/services/ads/google-lsa-leads.js + lsa-summary.js.
 */
const mockDbState = {
  rows: {},
  first: {},
  rawResult: { rows: [] },
  insertReturning: [{ id: 'fb-1' }],
  updates: [],
  inserts: [],
};

function makeBuilder(table) {
  const b = {};
  const ops = [];
  const chain = (op) => (...args) => {
    ops.push({ op, args });
    if (op === 'update') mockDbState.updates.push({ table, payload: args[0] });
    if (op === 'insert') mockDbState.inserts.push({ table, payload: args[0] });
    return b;
  };
  for (const op of ['where', 'whereNot', 'whereNull', 'whereNotNull', 'whereIn', 'whereNotIn', 'whereRaw', 'leftJoin', 'join', 'orderBy', 'limit', 'select', 'onConflict', 'ignore', 'update', 'insert', 'delete']) {
    b[op] = jest.fn(chain(op));
  }
  b.count = jest.fn(() => b);
  b.returning = jest.fn(() => Promise.resolve(mockDbState.insertReturning));
  b.first = jest.fn(() => {
    const val = mockDbState.first?.[table];
    if (typeof val === 'function') return Promise.resolve(val(ops));
    return Promise.resolve(val ?? null);
  });
  b.then = (res, rej) => {
    const rows = typeof mockDbState.rows[table] === 'function' ? mockDbState.rows[table](ops) : (mockDbState.rows[table] || []);
    return Promise.resolve(rows).then(res, rej);
  };
  return b;
}

const postVisit = (row) => (ops) => {
  if (!ops.some((o) => o.op === 'where' && o.args[0] === 'created_at' && o.args[1] === '>=')) return null;
  const callFilter = ops.find((o) => o.op === 'where' && o.args[0] && typeof o.args[0] === 'object' && 'source_call_log_id' in o.args[0]);
  if (callFilter && String(row.source_call_log_id || '') !== String(callFilter.args[0].source_call_log_id || '')) return null;
  return row;
};

const mockDb = jest.fn((table) => makeBuilder(table));
mockDb.raw = jest.fn(() => Promise.resolve(mockDbState.rawResult));
mockDb.transaction = jest.fn(async (fn) => {
  const trx = (table) => makeBuilder(table);
  trx.raw = mockDb.raw;
  return fn(trx);
});
mockDb.schema = { hasTable: jest.fn(() => Promise.resolve(true)) };
jest.mock('../models/db', () => mockDb);
jest.mock('../services/logger', () => ({ error: jest.fn(), warn: jest.fn(), info: jest.fn() }));
jest.mock('../services/ads/google-ads-config', () => ({ errorText: (e) => e?.message || 'err' }));

const Feedback = require('../services/ads/google-lsa-feedback');

const {
  evaluateLeadFeedback,
  evaluateLeadRow,
  fetchPriorRelationship,
  resolveConfirmedOutOfAreaZip,
  syncRowDecision,
  buildProvideLeadFeedbackRequest,
  isSandboxOrTestContact,
  formatCreditDecision,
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
    const out = await Feedback.runLeadFeedback({ account: '7636809139', customer: { query: jest.fn(), localsLeadServices: { provideLeadFeedback } }, now: BASE_NOW });
    expect(out.mode).toBe('off');
    expect(mockDb).not.toHaveBeenCalled();
    expect(provideLeadFeedback).not.toHaveBeenCalled();

    process.env.GATE_LSA_LEAD_FEEDBACK = 'true';
    const outTypo = await Feedback.runLeadFeedback({ account: '7636809139', customer: { query: jest.fn(), localsLeadServices: { provideLeadFeedback } }, now: BASE_NOW });
    expect(outTypo.mode).toBe('off');
    expect(provideLeadFeedback).not.toHaveBeenCalled();
  });

  test('shadow mode records decided feedback row and NEVER calls Google provideLeadFeedback', async () => {
    process.env.GATE_LSA_LEAD_FEEDBACK = 'shadow';
    mockDbState.rows['lsa_leads as ll'] = [BASE_LEAD];
    mockDbState.first = { leads: { customer_id: 'cust-1' }, scheduled_services: postVisit({ id: 'visit-1' }) };
    const provideLeadFeedback = jest.fn();
    const query = jest.fn();

    const out = await Feedback.runLeadFeedback({ account: '7636809139', customer: { query, localsLeadServices: { provideLeadFeedback } }, now: BASE_NOW });
    expect(out).toEqual({ mode: 'shadow', evaluated: 1, decided: 1, sent: 0, skipped: 0, failed: 0 });
    expect(mockDbState.inserts.some((i) => i.table === 'lsa_lead_feedback' && i.payload.mode === 'shadow' && i.payload.status === 'decided')).toBe(true);
    expect(mockDbState.updates.some((u) => u.table === 'lsa_lead_feedback' && u.payload.status === 'skipped_already_submitted')).toBe(true);
    expect(provideLeadFeedback).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();

    mockDb.raw.mockResolvedValueOnce({}).mockResolvedValueOnce({
      rows: [{ id: 'fb-1', lsa_lead_id: 'lsa-1', google_lead_id: BASE_LEAD.google_lead_id, survey_answer: 'VERY_SATISFIED', survey_reason: 'BOOKED_CUSTOMER' }],
    });
    const direct = await sendPendingLive({ query, localsLeadServices: { provideLeadFeedback } }, BASE_NOW, '7636809139');
    expect(direct).toEqual({ sent: 0, skipped: 0, failed: 0 });
    expect(provideLeadFeedback).not.toHaveBeenCalled();
  });
});

describe('Deterministic evaluation rules, precedence, and settle windows', () => {
  test('positive booking wins even if duplicatePrior or out-of-area evidence exists', () => {
    expect(evaluateLeadFeedback({
      lead: { ...BASE_LEAD, lead_created_at: daysAgo(5) },
      now: BASE_NOW,
      booking: { scheduledServiceId: 'visit-1' },
      duplicatePrior: { id: 'lsa-old' },
      geoInfo: { confirmedOutOfArea: true, hasOpenEstimate: false, evidence: { call_log_id: 'call-1', service_zip: '33950' } },
    })).toEqual({
      survey_answer: 'VERY_SATISFIED',
      survey_reason: 'BOOKED_CUSTOMER',
      rule_id: 'booked_customer_v1',
      rule_version: 1,
      evidence: { scheduled_service_id: 'visit-1' },
    });
  });

  test('respects 2h positive settle window and windowIsClosed', () => {
    expect(evaluateLeadFeedback({ lead: { ...BASE_LEAD, lead_created_at: hoursAgo(1.5) }, now: BASE_NOW, booking: { scheduledServiceId: 'visit-1' } })).toBeNull();
    expect(evaluateLeadFeedback({ lead: BASE_LEAD, now: BASE_NOW, windowIsClosed: false, booking: { scheduledServiceId: 'visit-1' } })).toBeNull();
  });

  test('skips pre-existing, missing customer_id for negatives, sandbox/test contacts (including name/email), >30d leads, and already submitted', () => {
    expect(evaluateLeadFeedback({ lead: BASE_LEAD, now: BASE_NOW, hasPriorRelationship: true, booking: { scheduledServiceId: 'v-1' } })).toBeNull();
    expect(evaluateLeadFeedback({ lead: { ...BASE_LEAD, customer_id: null, lead_created_at: daysAgo(4) }, now: BASE_NOW, duplicatePrior: { id: 'lsa-0' } })).toBeNull();
    expect(evaluateLeadFeedback({ lead: { ...BASE_LEAD, match_basis: 'ambiguous' }, now: BASE_NOW, booking: { scheduledServiceId: 'v-1' } })).toBeNull();
    expect(evaluateLeadFeedback({ lead: { ...BASE_LEAD, lead_type: 'messages' }, now: BASE_NOW, booking: { scheduledServiceId: 'v-1' } })).toBeNull();
    expect(evaluateLeadFeedback({ lead: { ...BASE_LEAD, google_feedback_submitted: true }, now: BASE_NOW, booking: { scheduledServiceId: 'v-1' } })).toBeNull();
    expect(evaluateLeadFeedback({ lead: { ...BASE_LEAD, lead_created_at: daysAgo(31) }, now: BASE_NOW, booking: { scheduledServiceId: 'v-1' } })).toBeNull();

    process.env.ADAM_PHONE = '+19415553489';
    expect(isSandboxOrTestContact({ consumer_phone: '+19415553489' })).toBe(true);
    expect(isSandboxOrTestContact({ consumer_phone: '+19412412993' })).toBe(true);
    expect(isSandboxOrTestContact({ consumer_phone: null, consumer_phone_hash: Feedback.hashPhoneIdentity('+19412412993') })).toBe(true);
    expect(isSandboxOrTestContact({ consumer_name: 'Adam Martinez' })).toBe(true);
    expect(isSandboxOrTestContact(BASE_LEAD, [{ email: 'appreview+demo@wavespestcontrol.com' }])).toBe(true);
    expect(evaluateLeadFeedback({ lead: BASE_LEAD, now: BASE_NOW, booking: { scheduledServiceId: 'v-1' }, testContacts: [{ email: 'appreview+demo@wavespestcontrol.com' }] })).toBeNull();
  });

  test('duplicate rule requires charged=true, no credit_state, customer_id, and >=24h settle', () => {
    const dup = { duplicatePrior: { id: 'lsa-0' } };
    expect(evaluateLeadFeedback({ lead: { ...BASE_LEAD, lead_created_at: hoursAgo(20) }, now: BASE_NOW, ...dup })).toBeNull();
    expect(evaluateLeadFeedback({ lead: { ...BASE_LEAD, lead_created_at: hoursAgo(30), charged: false }, now: BASE_NOW, ...dup })).toBeNull();
    expect(evaluateLeadFeedback({ lead: { ...BASE_LEAD, lead_created_at: hoursAgo(30), credit_state: 'CREDITED' }, now: BASE_NOW, ...dup })).toBeNull();
    expect(evaluateLeadFeedback({ lead: { ...BASE_LEAD, lead_created_at: hoursAgo(30), credit_state: 'UNKNOWN' }, now: BASE_NOW, ...dup })).toBeNull();
    expect(evaluateLeadFeedback({ lead: { ...BASE_LEAD, lead_created_at: hoursAgo(30) }, now: BASE_NOW, ...dup })).toEqual({
      survey_answer: 'VERY_DISSATISFIED',
      survey_reason: 'DUPLICATE',
      rule_id: 'duplicate_30d_v1',
      rule_version: 1,
      evidence: { prior_lsa_lead_id: 'lsa-0' },
    });
  });

  test('geo mismatch requires >=72h, no open estimate, and affirmative call-owned out-of-area proof', () => {
    const outGeo = { confirmedOutOfArea: true, hasOpenEstimate: false, evidence: { call_log_id: 'call-1', service_zip: '33950' } };
    expect(evaluateLeadFeedback({ lead: { ...BASE_LEAD, lead_created_at: hoursAgo(48) }, now: BASE_NOW, geoInfo: outGeo })).toBeNull();
    expect(evaluateLeadFeedback({ lead: { ...BASE_LEAD, lead_created_at: hoursAgo(80) }, now: BASE_NOW, geoInfo: { ...outGeo, hasOpenEstimate: true } })).toBeNull();
    expect(evaluateLeadFeedback({ lead: { ...BASE_LEAD, lead_created_at: hoursAgo(80) }, now: BASE_NOW, geoInfo: { confirmedOutOfArea: false, hasOpenEstimate: false } })).toBeNull();
    expect(evaluateLeadFeedback({ lead: { ...BASE_LEAD, lead_created_at: hoursAgo(80) }, now: BASE_NOW, geoInfo: outGeo })).toEqual({
      survey_answer: 'VERY_DISSATISFIED',
      survey_reason: 'GEO_MISMATCH',
      rule_id: 'geo_mismatch_v1',
      rule_version: 1,
      evidence: { call_log_id: 'call-1', service_zip: '33950' },
    });
  });
});

describe('Live sending guards, API payload, caps, and crash recovery', () => {
  test('builds exact v23 ProvideLeadFeedbackRequest payloads', () => {
    expect(buildProvideLeadFeedbackRequest({ google_lead_id: 'customers/1/localServicesLeads/2', survey_answer: 'VERY_SATISFIED', survey_reason: 'BOOKED_CUSTOMER' }))
      .toEqual({ resource_name: 'customers/1/localServicesLeads/2', survey_answer: 'VERY_SATISFIED', survey_satisfied: { survey_satisfied_reason: 'BOOKED_CUSTOMER' } });
    expect(buildProvideLeadFeedbackRequest({ google_lead_id: 'customers/1/localServicesLeads/3', survey_answer: 'VERY_DISSATISFIED', survey_reason: 'DUPLICATE' }))
      .toEqual({ resource_name: 'customers/1/localServicesLeads/3', survey_answer: 'VERY_DISSATISFIED', survey_dissatisfied: { survey_dissatisfied_reason: 'DUPLICATE' } });
    expect(formatCreditDecision(5)).toBe('FAIL_NOT_ELIGIBLE');
  });

  test('live send updates refreshed booking evidence even when rating stays BOOKED_CUSTOMER and retries pre-submit transient reads', async () => {
    process.env.GATE_LSA_LEAD_FEEDBACK = 'live';
    const row = {
      id: 'fb-1',
      lsa_lead_id: 'lsa-1',
      google_lead_id: BASE_LEAD.google_lead_id,
      survey_answer: 'VERY_SATISFIED',
      survey_reason: 'BOOKED_CUSTOMER',
      evidence: { scheduled_service_id: 'visit-cancelled' },
    };
    mockDbState.first = { lsa_leads: BASE_LEAD, leads: { customer_id: 'cust-1' }, scheduled_services: postVisit({ id: 'visit-new' }) };
    mockDb.raw
      .mockResolvedValueOnce({}).mockResolvedValueOnce({ rows: [row] })
      .mockResolvedValueOnce({}).mockResolvedValueOnce({ rows: [] });
    const query = jest.fn().mockResolvedValue([{ local_services_lead: { lead_charged: true, lead_feedback_submitted: false } }]);
    const provideLeadFeedback = jest.fn().mockResolvedValueOnce({ credit_issuance_decision: 5 });

    const out = await sendPendingLive({ query, localsLeadServices: { provideLeadFeedback } }, BASE_NOW, '7636809139');
    expect(out).toEqual({ sent: 1, skipped: 0, failed: 0 });
    expect(mockDbState.updates.some((u) => u.payload.evidence?.scheduled_service_id === 'visit-new')).toBe(true);
    expect(mockDbState.updates.some((u) => u.payload.credit_issuance_decision === 'FAIL_NOT_ELIGIBLE')).toBe(true);

    // Pre-submit transient error returns row to decided (up to 3 retries) instead of failing permanently.
    mockDbState.updates = [];
    mockDb.raw.mockResolvedValueOnce({}).mockResolvedValueOnce({ rows: [row] });
    const failingQuery = jest.fn().mockRejectedValueOnce(new Error('transient_read_timeout'));
    const outRetry = await sendPendingLive({ query: failingQuery, localsLeadServices: { provideLeadFeedback } }, BASE_NOW, '7636809139');
    expect(outRetry).toEqual({ sent: 0, skipped: 0, failed: 1 });
    expect(mockDbState.updates.some((u) => u.payload.status === 'decided' && u.payload.evidence?.pre_submit_retries === 1)).toBe(true);
  });

  test('live send stops immediately if stale reconciliation cannot read Google', async () => {
    process.env.GATE_LSA_LEAD_FEEDBACK = 'live';
    mockDbState.rows['lsa_lead_feedback as fb'] = [{ id: 'fb-stale', lsa_lead_id: 'lsa-stale', google_lead_id: 'customers/1/localServicesLeads/999' }];
    const query = jest.fn().mockRejectedValueOnce(new Error('google_down'));
    const provideLeadFeedback = jest.fn();
    const out = await sendPendingLive({ query, localsLeadServices: { provideLeadFeedback } }, BASE_NOW, '7636809139');
    expect(out).toEqual({ sent: 0, skipped: 0, failed: 1 });
    expect(provideLeadFeedback).not.toHaveBeenCalled();
  });

  test('live send re-reads lead_feedback_submitted and skips if already submitted in Google UI', async () => {
    process.env.GATE_LSA_LEAD_FEEDBACK = 'live';
    const row = { id: 'fb-1', lsa_lead_id: 'lsa-1', google_lead_id: BASE_LEAD.google_lead_id, survey_answer: 'VERY_SATISFIED', survey_reason: 'BOOKED_CUSTOMER' };
    mockDb.raw
      .mockResolvedValueOnce({}).mockResolvedValueOnce({ rows: [row] })
      .mockResolvedValueOnce({}).mockResolvedValueOnce({ rows: [] });
    const query = jest.fn().mockResolvedValue([{ local_services_lead: { resource_name: row.google_lead_id, lead_charged: true, lead_feedback_submitted: true } }]);
    const provideLeadFeedback = jest.fn();

    const out = await sendPendingLive({ query, localsLeadServices: { provideLeadFeedback } }, BASE_NOW, '7636809139');
    expect(out).toEqual({ sent: 0, skipped: 1, failed: 0 });
    expect(provideLeadFeedback).not.toHaveBeenCalled();
    expect(mockDbState.updates.some((u) => u.table === 'lsa_lead_feedback' && u.payload.status === 'skipped_already_submitted')).toBe(true);
  });

  test('live send re-evaluates queued shadow duplicate -> upgrades to booked_customer if customer later booked', async () => {
    process.env.GATE_LSA_LEAD_FEEDBACK = 'live';
    const row = { id: 'fb-1', lsa_lead_id: 'lsa-1', google_lead_id: BASE_LEAD.google_lead_id, survey_answer: 'VERY_DISSATISFIED', survey_reason: 'DUPLICATE' };
    mockDbState.first = { lsa_leads: { ...BASE_LEAD, lead_created_at: daysAgo(3) }, leads: { customer_id: 'cust-1' }, scheduled_services: postVisit({ id: 'visit-9' }) };
    mockDb.raw
      .mockResolvedValueOnce({}).mockResolvedValueOnce({ rows: [row] })
      .mockResolvedValueOnce({}).mockResolvedValueOnce({ rows: [] });
    const query = jest.fn().mockResolvedValue([{ local_services_lead: { lead_charged: true, lead_feedback_submitted: false } }]);
    const provideLeadFeedback = jest.fn().mockResolvedValueOnce({ credit_issuance_decision: 3 });

    const out = await sendPendingLive({ query, localsLeadServices: { provideLeadFeedback } }, BASE_NOW, '7636809139');
    expect(out).toEqual({ sent: 1, skipped: 0, failed: 0 });
    expect(provideLeadFeedback).toHaveBeenCalledWith({
      resource_name: BASE_LEAD.google_lead_id,
      survey_answer: 'VERY_SATISFIED',
      survey_satisfied: { survey_satisfied_reason: 'BOOKED_CUSTOMER' },
    });
  });

  test('live send keeps status=sending on uncertain API timeout so reconciliation checks Google next run', async () => {
    process.env.GATE_LSA_LEAD_FEEDBACK = 'live';
    const row = { id: 'fb-1', lsa_lead_id: 'lsa-1', google_lead_id: BASE_LEAD.google_lead_id, survey_answer: 'VERY_SATISFIED', survey_reason: 'BOOKED_CUSTOMER' };
    mockDbState.first = { lsa_leads: BASE_LEAD, leads: { customer_id: 'cust-1' }, scheduled_services: postVisit({ id: 'visit-1' }) };
    mockDb.raw.mockResolvedValueOnce({}).mockResolvedValueOnce({ rows: [row] });
    const query = jest.fn().mockResolvedValue([{ local_services_lead: { lead_charged: true, lead_feedback_submitted: false } }]);
    const provideLeadFeedback = jest.fn().mockRejectedValueOnce(new Error('deadline_exceeded'));

    const out = await sendPendingLive({ query, localsLeadServices: { provideLeadFeedback } }, BASE_NOW, '7636809139');
    expect(out).toEqual({ sent: 0, skipped: 0, failed: 1 });
    expect(mockDbState.updates.some((u) => u.table === 'lsa_lead_feedback' && u.payload.evidence?.submit_attempted === true)).toBe(true);
    expect(mockDbState.updates.some((u) => u.table === 'lsa_lead_feedback' && u.payload.error_message === 'deadline_exceeded' && !('status' in u.payload))).toBe(true);
  });

  test('respects atomic daily cap when claim CTE returns no rows', async () => {
    process.env.GATE_LSA_LEAD_FEEDBACK = 'live';
    const provideLeadFeedback = jest.fn();
    const out = await sendPendingLive({ query: jest.fn(), localsLeadServices: { provideLeadFeedback } }, BASE_NOW, '7636809139');
    expect(out).toEqual({ sent: 0, skipped: 0, failed: 0 });
    expect(provideLeadFeedback).not.toHaveBeenCalled();
  });

  test('reconciles stale sending rows via Google GAQL and separates manual rating vs API submit recovery', async () => {
    process.env.GATE_LSA_LEAD_FEEDBACK = 'live';
    mockDbState.rows['lsa_lead_feedback as fb'] = [
      { id: 'fb-submitted', lsa_lead_id: 'lsa-sub', google_lead_id: 'customers/1/localServicesLeads/999', evidence: { submit_attempted: true } },
      { id: 'fb-manual', lsa_lead_id: 'lsa-man', google_lead_id: 'customers/1/localServicesLeads/996', evidence: { scheduled_service_id: 'v-0' } },
      { id: 'fb-presend', lsa_lead_id: 'lsa-pre', google_lead_id: 'customers/1/localServicesLeads/998', evidence: { scheduled_service_id: 'v-1' } },
      { id: 'fb-uncertain', lsa_lead_id: 'lsa-unc', google_lead_id: 'customers/1/localServicesLeads/997', evidence: { scheduled_service_id: 'v-2', submit_attempted: true } },
    ];
    const query = jest.fn()
      .mockResolvedValueOnce([{ local_services_lead: { lead_feedback_submitted: true } }])
      .mockResolvedValueOnce([{ local_services_lead: { lead_feedback_submitted: true } }])
      .mockResolvedValueOnce([{ local_services_lead: { lead_feedback_submitted: false } }])
      .mockResolvedValueOnce([{ local_services_lead: { lead_feedback_submitted: false } }]);
    const provideLeadFeedback = jest.fn();
    await sendPendingLive({ query, localsLeadServices: { provideLeadFeedback } }, BASE_NOW, '7636809139');
    expect(provideLeadFeedback).not.toHaveBeenCalled();
    expect(mockDbState.updates.some((u) => u.table === 'lsa_lead_feedback' && u.payload.status === 'sent' && u.payload.sent_at)).toBe(true);
    expect(mockDbState.updates.some((u) => u.table === 'lsa_lead_feedback' && u.payload.status === 'skipped_already_submitted' && !u.payload.sent_at)).toBe(true);
    expect(mockDbState.updates.some((u) => u.table === 'lsa_lead_feedback' && u.payload.status === 'decided' && u.payload.evidence?.pre_submit_retries === 1)).toBe(true);
    expect(mockDbState.updates.some((u) => u.table === 'lsa_lead_feedback' && u.payload.status === 'failed' && u.payload.error_message === 'reconciled_not_submitted')).toBe(true);

    // Missing provideLeadFeedback in live mode surfaces failed: 1 for job_health.
    const broken = await sendPendingLive({ query }, BASE_NOW, '7636809139');
    expect(broken).toEqual({ sent: 0, skipped: 0, failed: 1 });
  });

  test('resolveConfirmedOutOfAreaZip uses real address-validation statuses for corrected in-area and out_of_service_area', () => {
    for (const status of ['missing_component', 'ambiguous', 'confirm_needed', 'not_attempted', 'api_unavailable']) {
      expect(resolveConfirmedOutOfAreaZip(
        { invalid_reason: 'out_of_area' },
        { status, hasUnconfirmed: false, inServiceArea: false, normalized: { postal_code: '33950', city: 'Punta Gorda' } },
        null,
      )).toBeNull();
    }
    expect(resolveConfirmedOutOfAreaZip(
      { invalid_reason: 'out_of_area' },
      { status: 'out_of_service_area', hasUnconfirmed: true, inServiceArea: false, normalized: { postal_code: '33950' } },
      { zip: '33950' },
    )).toBeNull();
    // Corrected in-area address is never overridden by a stale out-of-area lead ZIP.
    expect(resolveConfirmedOutOfAreaZip(
      { invalid_reason: 'out_of_area' },
      { status: 'corrected', hasUnconfirmed: false, inServiceArea: true, normalized: { postal_code: '34205', city: 'Bradenton', street_line_1: '100 Main St' } },
      { zip: '33950', city: 'Punta Gorda', address: 'Punta Gorda, FL' },
    )).toBeNull();
    expect(resolveConfirmedOutOfAreaZip(
      { invalid_reason: 'out_of_area' },
      { status: 'validated_accept', hasUnconfirmed: false, inServiceArea: true, normalized: { postal_code: '34205', city: 'Bradenton' } },
      { zip: '34205', city: 'Punta Gorda', address: 'Punta Gorda, FL' },
    )).toBeNull();
    expect(resolveConfirmedOutOfAreaZip(
      { invalid_reason: 'out_of_area' },
      { status: 'out_of_service_area', hasUnconfirmed: false, inServiceArea: false, normalized: { postal_code: '33950', city: 'Punta Gorda' } },
      { zip: '34205' },
    )).toBeNull();
    expect(resolveConfirmedOutOfAreaZip(
      { invalid_reason: 'out_of_area' },
      { status: 'out_of_service_area', hasUnconfirmed: false, inServiceArea: false, normalized: { postal_code: '33950', city: 'Punta Gorda' } },
      null,
    )).toBe('33950');
    expect(resolveConfirmedOutOfAreaZip(
      { invalid_reason: 'out_of_area' },
      { status: 'missing_component' },
      { zip: '33950', city: 'Punta Gorda' },
    )).toBe('33950');
    // Excluded city paired with a served ZIP (e.g. Punta Gorda + Bradenton 34205) is rejected.
    expect(resolveConfirmedOutOfAreaZip(
      { invalid_reason: 'out_of_area' },
      { status: 'missing_component' },
      { zip: '34205', city: 'Punta Gorda', address: 'Punta Gorda, FL 34205' },
    )).toBeNull();
  });

  test('fetchPriorRelationship ignores earlier unaccepted quotes and evaluateLeadRow checks owned estimates and invoice visits', async () => {
    mockDbState.first = { customers: { customer_since: null, member_since: null }, scheduled_services: null, estimates: null, invoices: null };
    await expect(fetchPriorRelationship('cust-1', BASE_NOW)).resolves.toBe(false);

    mockDbState.first = { customers: { customer_since: null, member_since: null }, estimates: { id: 'est-accepted' } };
    await expect(fetchPriorRelationship('cust-1', BASE_NOW)).resolves.toBe(true);

    // Same customer with two LSA leads and an unattributed booking -> defer both leads (no false BOOKED_CUSTOMER).
    const leadTwo = { ...BASE_LEAD, id: 'lsa-2', call_log_id: 'call-2', customer_id: 'cust-1', lead_id: 'lead-2', lead_created_at: hoursAgo(4) };
    mockDbState.first = {
      call_log: { customer_id: 'cust-1' },
      leads: { id: 'lead-2', customer_id: 'cust-1' },
      lsa_leads: { id: 'lsa-1', lead_created_at: hoursAgo(8) },
      scheduled_services: postVisit({ id: 'visit-1', source_call_log_id: null }),
    };
    await expect(evaluateLeadRow(leadTwo, BASE_NOW)).resolves.toBeNull();

    // Paid invoice tied to another call's visit never credits this lead even without a sibling LSA row.
    mockDbState.first = {
      call_log: { customer_id: 'cust-1' },
      leads: { id: 'lead-2', customer_id: 'cust-1' },
      lsa_leads: null,
      invoices: { id: 'inv-other', scheduled_service_id: 'visit-other' },
      scheduled_services: (ops) => {
        const byId = ops.find((o) => o.op === 'where' && o.args[0] && typeof o.args[0] === 'object' && o.args[0].id === 'visit-other');
        return byId ? { id: 'visit-other', source_call_log_id: 'call-1' } : null;
      },
    };
    await expect(evaluateLeadRow(leadTwo, BASE_NOW)).resolves.toBeNull();

    // Lead's explicitly linked accepted estimate overrides an unrelated earlier accepted estimate even with a sibling lead.
    mockDbState.first = {
      call_log: { customer_id: 'cust-1' },
      leads: { id: 'lead-2', customer_id: 'cust-1', estimate_id: 'est-owned' },
      lsa_leads: { id: 'lsa-1', lead_created_at: hoursAgo(8) },
      estimates: (ops) => {
        if (!ops.some((o) => o.op === 'whereRaw' && String(o.args[0]).includes('>='))) return null;
        const byId = ops.find((o) => o.op === 'where' && o.args[0] && typeof o.args[0] === 'object' && o.args[0].id === 'est-owned');
        return byId ? { id: 'est-owned' } : { id: 'est-unrelated' };
      },
    };
    await expect(evaluateLeadRow(leadTwo, BASE_NOW)).resolves.toMatchObject({ survey_reason: 'BOOKED_CUSTOMER', evidence: { estimate_id: 'est-owned' } });

    // Unconfirmed pending voice-agent booking request (and unreviewed moved confirmed row) never count as BOOKED_CUSTOMER.
    for (const unconfirmedVisit of [
      { id: 'visit-pending', status: 'pending', source_action: 'voice_agent', customer_confirmed: false, source_call_log_id: 'call-2' },
      { id: 'visit-unreviewed', status: 'confirmed', source_action: 'voice_agent', customer_confirmed: false, source_call_log_id: 'call-2' },
    ]) {
      mockDbState.first = {
        call_log: { customer_id: 'cust-1' },
        leads: { id: 'lead-2', customer_id: 'cust-1' },
        lsa_leads: null,
        scheduled_services: postVisit(unconfirmedVisit),
      };
      await expect(evaluateLeadRow(leadTwo, BASE_NOW)).resolves.toBeNull();
    }

    // Explicit source_call_log_id matching THIS lead's call proves ownership even when an earlier visit belongs to another call.
    mockDbState.first = {
      call_log: { customer_id: 'cust-1' },
      leads: { id: 'lead-2', customer_id: 'cust-1' },
      lsa_leads: { id: 'lsa-1', lead_created_at: hoursAgo(8) },
      scheduled_services: (ops) => {
        if (!ops.some((o) => o.op === 'where' && o.args[0] === 'created_at' && o.args[1] === '>=')) return null;
        expect(ops.some((o) => o.op === 'whereIn' && o.args[0] === 'status' && o.args[1].includes('confirmed') && !o.args[1].includes('pending'))).toBe(true);
        const callFilter = ops.find((o) => o.op === 'where' && o.args[0] && typeof o.args[0] === 'object' && 'source_call_log_id' in o.args[0]);
        if (callFilter?.args[0].source_call_log_id === 'call-2') return { id: 'visit-2', status: 'confirmed', customer_confirmed: true, source_call_log_id: 'call-2' };
        return { id: 'visit-1', status: 'confirmed', customer_confirmed: true, source_call_log_id: 'call-1' };
      },
    };
    await expect(evaluateLeadRow(leadTwo, BASE_NOW)).resolves.toMatchObject({ survey_reason: 'BOOKED_CUSTOMER', evidence: { scheduled_service_id: 'visit-2' } });
  });

  test('evaluateLeadRow refuses mismatched or completely unlinked customer links', async () => {
    const lead = { ...BASE_LEAD, call_log_id: 'call-1', lead_id: 'lead-1', customer_id: 'cust-1', lead_created_at: hoursAgo(4) };
    mockDbState.first = { call_log: { customer_id: null }, leads: { customer_id: null }, scheduled_services: postVisit({ id: 'visit-1' }) };
    await expect(evaluateLeadRow(lead, BASE_NOW)).resolves.toBeNull();

    mockDbState.first = { call_log: { customer_id: 'cust-other' }, leads: { customer_id: 'cust-1' }, scheduled_services: postVisit({ id: 'visit-1' }) };
    await expect(evaluateLeadRow(lead, BASE_NOW)).resolves.toBeNull();

    mockDbState.first = { call_log: { customer_id: 'cust-1' }, leads: { customer_id: 'cust-other' }, scheduled_services: postVisit({ id: 'visit-1' }) };
    await expect(evaluateLeadRow(lead, BASE_NOW)).resolves.toBeNull();

    mockDbState.first = { call_log: { customer_id: 'cust-1' }, leads: { customer_id: 'cust-1' }, scheduled_services: postVisit({ id: 'visit-1' }) };
    await expect(evaluateLeadRow(lead, BASE_NOW)).resolves.toMatchObject({ survey_reason: 'BOOKED_CUSTOMER' });
  });

  test('syncRowDecision compares evidence key-order-independently and preserves pre_submit_retries', async () => {
    const row = {
      id: 'lsa-1',
      google_lead_id: BASE_LEAD.google_lead_id,
      existing_fb_id: 'fb-1',
      existing_answer: 'VERY_SATISFIED',
      existing_reason: 'BOOKED_CUSTOMER',
      existing_evidence: { scheduled_service_id: 'visit-1', pre_submit_retries: 2 },
    };
    const decision = {
      survey_answer: 'VERY_SATISFIED',
      survey_reason: 'BOOKED_CUSTOMER',
      rule_id: 'booked_customer_v1',
      rule_version: 1,
      evidence: { scheduled_service_id: 'visit-2' },
    };
    const out = await syncRowDecision(row, decision, 'live', BASE_NOW);
    expect(out).toBe('decided');
    expect(mockDbState.updates).toHaveLength(1);
    expect(mockDbState.updates[0].payload.evidence).toEqual({ scheduled_service_id: 'visit-2', pre_submit_retries: 2 });

    mockDbState.updates = [];
    const unchanged = await syncRowDecision({
      ...row,
      existing_evidence: { pre_submit_retries: 2, invoice_id: 'inv-1', scheduled_service_id: 'visit-2' },
    }, { ...decision, evidence: { scheduled_service_id: 'visit-2', invoice_id: 'inv-1' } }, 'live', BASE_NOW);
    expect(unchanged).toBe('skipped');
    expect(mockDbState.updates).toHaveLength(0);
  });
});
