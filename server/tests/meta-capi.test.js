// Tests services/ads/meta-data-manager.js — Meta Conversions API upload.

let sentRows = [];   // rows existingSent() should return
let priorRow;        // row logUpload's pre-write lookup should return
const insertCalls = [];

const mockDb = jest.fn(() => {
  const b = {};
  b.where = jest.fn(() => b);
  b.whereIn = jest.fn(() => b);
  b.select = jest.fn(() => Promise.resolve(sentRows));
  b.first = jest.fn(() => Promise.resolve(priorRow));
  b.insert = jest.fn((row) => {
    insertCalls.push(row);
    return { onConflict: jest.fn(() => ({ merge: jest.fn(() => Promise.resolve(1)) })) };
  });
  return b;
});
mockDb.fn = { now: () => 'NOW()' };

jest.mock('../models/db', () => mockDb);
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../utils/cron-lock', () => ({ runExclusive: (_n, fn) => fn() }));
jest.mock('../utils/datetime-et', () => ({ etDateString: () => '2026-06-26', addETDays: (d) => d }));

// Reuse-from-data-manager mock: provide collectCandidates + hashing helpers.
const mockCollect = jest.fn();
jest.mock('../services/ads/data-manager', () => ({
  _private: {
    collectCandidates: (...a) => mockCollect(...a),
    // Same rule as data-manager.exclusionReason (pinned in data-manager.test.js).
    exclusionReason: (c) => (c.internalTest ? 'internal_test' : null),
    sha256Hex: (s) => `h:${s}`,
    normalizeEmail: (e) => (e && String(e).includes('@') ? String(e).trim().toLowerCase() : null),
    normalizePhone: (p) => {
      const d = String(p || '').replace(/\D/g, '');
      if (d.length === 10) return `+1${d}`;
      if (d.length === 11 && d[0] === '1') return `+${d}`;
      return null;
    },
  },
}));

const MetaCapi = require('../services/ads/meta-data-manager');
const { buildUserData, buildEvent, skipReason, resolveMode } = MetaCapi._private;

const env = process.env;
beforeEach(() => {
  jest.clearAllMocks();
  sentRows = [];
  priorRow = undefined;
  insertCalls.length = 0;
  process.env = { ...env, META_CAPI_PIXEL_ID: 'px1', META_CAPI_ACCESS_TOKEN: 'tok' };
  delete process.env.META_CAPI_ALLOW_UPLOADS;
  delete process.env.META_CAPI_TEST_EVENT_CODE;
  delete process.env.META_CAPI_VALIDATE_ONLY;
});
afterAll(() => { process.env = env; });

// Default to a recent event so the 7-day Meta window guard treats it as sendable
// regardless of the wall clock the test runs on.
const recentTs = () => new Date(Date.now() - 2 * 86400000).toISOString();
const lead = (over = {}) => ({
  conversionType: 'qualified_lead',
  transactionId: 'waves_qualified_lead:L1',
  eventTimestamp: recentTs(),
  email: 'a@b.com', phone: '(941) 318-7612', fbc: null, fbp: 'fb.1.1.99', fbclid: null,
  conversionValue: null, currency: 'USD', leadId: 'L1', ...over,
});

describe('buildUserData', () => {
  test('hashes email + phone (digits, no +) and passes fbc/fbp', () => {
    const ud = buildUserData(lead({ fbc: 'fb.1.1.abc' }), 1700000000);
    expect(ud.em).toEqual(['h:a@b.com']);
    expect(ud.ph).toEqual(['h:19413187612']);
    expect(ud.fbc).toBe('fb.1.1.abc');
    expect(ud.fbp).toBe('fb.1.1.99');
  });

  test('builds fbc from fbclid when fbc absent', () => {
    const ud = buildUserData(lead({ fbc: null, fbclid: 'CLK', email: null, phone: null, fbp: null }), 1700000000);
    expect(ud.fbc).toBe('fb.1.1700000000000.CLK');
  });
});

describe('buildEvent / skipReason', () => {
  test('builds a Lead event with dedup event_id', () => {
    // buildEvent itself ignores age (the 7-day guard lives in skipReason), so a
    // fixed timestamp is fine here.
    const c = lead({ eventTimestamp: '2026-06-20T12:00:00Z' });
    const e = buildEvent(c);
    expect(e).toMatchObject({ event_name: 'Lead', event_id: 'waves_qualified_lead:L1', action_source: 'system_generated' });
    expect(e.event_time).toBe(Math.floor(Date.parse('2026-06-20T12:00:00Z') / 1000));
    expect(e.custom_data).toBeUndefined(); // no value on a lead
  });

  test('Purchase event carries custom_data value/currency', () => {
    const e = buildEvent(lead({ conversionType: 'completed_job_revenue', transactionId: 'waves_completed_job:S1', conversionValue: 250 }));
    expect(e.event_name).toBe('Purchase');
    expect(e.custom_data).toEqual({ value: 250, currency: 'USD' });
  });

  test('skipReason flags no match keys + missing purchase value + too-old events', () => {
    expect(skipReason(lead({ email: null, phone: null, fbp: null, fbc: null, fbclid: null }))).toBe('missing_match_keys');
    expect(skipReason(lead({ conversionType: 'completed_job_revenue', conversionValue: 0 }))).toBe('missing_conversion_value');
    // Meta rejects the whole batch on a >7-day-old event — guard drops it.
    expect(skipReason(lead({ eventTimestamp: new Date(Date.now() - 10 * 86400000).toISOString() }))).toBe('event_too_old');
    expect(skipReason(lead())).toBeNull();
  });

  test('consent-suppressed candidate with no remaining keys is labeled consent_suppressed', () => {
    // collectCandidates nulls email/phone on marketing opt-outs and stamps the flag.
    expect(skipReason(lead({ email: null, phone: null, fbp: null, fbc: null, fbclid: null, consentSuppressed: true })))
      .toBe('consent_suppressed');
  });

  test('consent-suppressed candidate keeps measuring through its click id, without hashed PII', () => {
    const c = lead({ email: null, phone: null, fbp: null, fbc: null, fbclid: 'click-1', consentSuppressed: true });
    expect(skipReason(c)).toBeNull();
    const e = buildEvent(c);
    expect(e.user_data.fbc).toMatch(/click-1$/);
    expect(e.user_data.em).toBeUndefined();
    expect(e.user_data.ph).toBeUndefined();
  });
});

describe('resolveMode', () => {
  test('not live + no test code -> cannot send', () => {
    expect(resolveMode(false)).toMatchObject({ live: false, testMode: true, canSend: false });
  });
  test('not live + test code -> dry run', () => {
    process.env.META_CAPI_TEST_EVENT_CODE = 'TEST1';
    expect(resolveMode(false)).toMatchObject({ testMode: true, canSend: true });
  });
  test('live -> real send', () => {
    process.env.META_CAPI_ALLOW_UPLOADS = 'true';
    expect(resolveMode(false)).toMatchObject({ live: true, testMode: false, canSend: true });
  });
});

describe('uploadConversions', () => {
  test('returns configured:false when creds missing', async () => {
    delete process.env.META_CAPI_PIXEL_ID;
    const r = await MetaCapi.uploadConversions({ conversionType: 'qualified_lead' });
    expect(r.configured).toBe(false);
  });

  test('refuses to send when not allowed and no test code', async () => {
    const r = await MetaCapi.uploadConversions({ conversionType: 'qualified_lead' });
    expect(r).toMatchObject({ skipped: true, reason: 'no_test_event_code' });
  });

  test('live: sends events and logs as sent', async () => {
    process.env.META_CAPI_ALLOW_UPLOADS = 'true';
    mockCollect.mockResolvedValue([lead()]);
    global.fetch = jest.fn().mockResolvedValue({ ok: true, json: async () => ({ events_received: 1, fbtrace_id: 'x' }) });

    const r = await MetaCapi.uploadConversions({ conversionType: 'qualified_lead', validateOnly: false });

    expect(global.fetch).toHaveBeenCalledTimes(1);
    const body = JSON.parse(global.fetch.mock.calls[0][1].body);
    expect(body.data[0].event_name).toBe('Lead');
    expect(body.test_event_code).toBeUndefined();
    expect(r).toMatchObject({ sent: 1, eventsReceived: 1, testMode: false });
    expect(insertCalls[0]).toMatchObject({ status: 'sent', event_id: 'waves_qualified_lead:L1' });
  });

  test('live: a consent-suppressed no-key candidate is skipped, the rest still send', async () => {
    process.env.META_CAPI_ALLOW_UPLOADS = 'true';
    mockCollect.mockResolvedValue([
      lead({ transactionId: 'waves_qualified_lead:OPTOUT', email: null, phone: null, fbp: null, fbc: null, fbclid: null, consentSuppressed: true }),
      lead(),
    ]);
    global.fetch = jest.fn().mockResolvedValue({ ok: true, json: async () => ({ events_received: 1, fbtrace_id: 'x' }) });

    const r = await MetaCapi.uploadConversions({ conversionType: 'qualified_lead', validateOnly: false });

    expect(r).toMatchObject({ sent: 1, candidates: 2 });
    expect(r.skipped).toEqual([{ event_id: 'waves_qualified_lead:OPTOUT', reason: 'consent_suppressed' }]);
    const body = JSON.parse(global.fetch.mock.calls[0][1].body);
    expect(body.data).toHaveLength(1);
    expect(body.data[0].event_id).toBe('waves_qualified_lead:L1');
  });

  test('dry run: sends to Test Events and logs validated', async () => {
    process.env.META_CAPI_TEST_EVENT_CODE = 'TEST1'; // not live -> dry run
    mockCollect.mockResolvedValue([lead()]);
    global.fetch = jest.fn().mockResolvedValue({ ok: true, json: async () => ({ events_received: 1 }) });

    const r = await MetaCapi.uploadConversions({ conversionType: 'qualified_lead' });

    const body = JSON.parse(global.fetch.mock.calls[0][1].body);
    expect(body.test_event_code).toBe('TEST1');
    expect(r).toMatchObject({ testMode: true, validated: 1, sent: 0 });
    expect(insertCalls[0]).toMatchObject({ status: 'validated', test_mode: true });
  });

  test('a forced test run does not downgrade an already-sent row', async () => {
    process.env.META_CAPI_TEST_EVENT_CODE = 'TEST1'; // dry run
    mockCollect.mockResolvedValue([lead()]);
    priorRow = { status: 'sent' }; // event already uploaded live
    global.fetch = jest.fn().mockResolvedValue({ ok: true, json: async () => ({ events_received: 1 }) });

    const r = await MetaCapi.uploadConversions({ conversionType: 'qualified_lead', force: true });
    // The test event is sent to Test Events, but the 'sent' log row is preserved
    // (no validated/null-sent_at overwrite), so the next live cron won't re-upload.
    expect(r.testMode).toBe(true);
    expect(insertCalls).toHaveLength(0);
  });

  test('skips already-sent events (dedup by event_id)', async () => {
    process.env.META_CAPI_ALLOW_UPLOADS = 'true';
    mockCollect.mockResolvedValue([lead()]);
    sentRows = [{ event_id: 'waves_qualified_lead:L1' }];
    global.fetch = jest.fn();

    const r = await MetaCapi.uploadConversions({ conversionType: 'qualified_lead', validateOnly: false });
    expect(global.fetch).not.toHaveBeenCalled();
    expect(r.sent).toBe(0);
    expect(r.skipped).toEqual([{ event_id: 'waves_qualified_lead:L1', reason: 'already_sent' }]);
  });

  test('live: HTTP 200 with unreadable JSON is logged failed and never marked sent', async () => {
    process.env.META_CAPI_ALLOW_UPLOADS = 'true';
    mockCollect.mockResolvedValue([lead()]);
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => { throw new SyntaxError('Unexpected end of JSON input'); },
    });

    const r = await MetaCapi.uploadConversions({ conversionType: 'qualified_lead', validateOnly: false });
    expect(r).toMatchObject({ sent: 0, error: 'Meta CAPI returned unreadable JSON response' });
    expect(insertCalls).toHaveLength(1);
    expect(insertCalls[0]).toMatchObject({
      status: 'failed',
      event_id: 'waves_qualified_lead:L1',
      error_message: 'Meta CAPI returned unreadable JSON response',
    });
  });

  test('live: partial or missing events_received is logged failed so retries happen instead of silent drops', async () => {
    process.env.META_CAPI_ALLOW_UPLOADS = 'true';
    mockCollect.mockResolvedValue([
      lead({ transactionId: 'waves_qualified_lead:L1' }),
      lead({ transactionId: 'waves_qualified_lead:L2', leadId: 'L2' }),
    ]);
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ events_received: 1, fbtrace_id: 'partial-1' }),
    });

    const r = await MetaCapi.uploadConversions({ conversionType: 'qualified_lead', validateOnly: false });
    expect(r.sent).toBe(0);
    expect(r.error).toMatch(/receipt mismatch: sent 2, received 1/);
    expect(insertCalls).toHaveLength(2);
    expect(insertCalls.every((row) => row.status === 'failed')).toBe(true);
  });

  test('live: HTTP 200 with missing events_received fails closed and protects already-sent rows', async () => {
    process.env.META_CAPI_ALLOW_UPLOADS = 'true';
    mockCollect.mockResolvedValue([lead()]);
    priorRow = { status: 'sent' };
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ fbtrace_id: 'no-count' }),
    });

    const r = await MetaCapi.uploadConversions({ conversionType: 'qualified_lead', validateOnly: false, force: true });
    expect(r.sent).toBe(0);
    expect(r.error).toMatch(/receipt mismatch: sent 1, received missing/);
    expect(insertCalls).toHaveLength(0);
  });
});


describe('extra match keys (name / location / external_id)', () => {
  const base = { email: 'a@x.com', phone: null, firstName: 'Jo-Ann', lastName: "O'Neil", city: 'Palm Harbor', state: 'Florida', zip: '34221-1234', externalId: 'CUST-1' };

  test('adds fn/ln/ct/st/zp/country/external_id, normalized per Meta then hashed, as arrays', () => {
    expect(buildUserData(base, 1)).toEqual({
      em: ['h:a@x.com'],
      fn: ['h:joann'], ln: ['h:oneil'], ct: ['h:palmharbor'], st: ['h:fl'], zp: ['h:34221'], country: ['h:us'],
      external_id: ['h:cust-1'],
    });
  });
  test('unusable values are omitted (non-US ZIP, unknown state, placeholder name)', () => {
    const ud = buildUserData({ email: 'a@x.com', firstName: 'Unknown', state: 'Ontario', zip: 'K1A 0B1' }, 1);
    expect(ud).toEqual({ em: ['h:a@x.com'] });
  });
  test('extras never make an event sendable on their own (no email/phone/fbc/fbp)', () => {
    const c = { conversionType: 'qualified_lead', eventTimestamp: recentTs(), transactionId: 't1', ...base, email: null };
    expect(buildEvent(c)).toBeNull();
    expect(skipReason(c)).toBe('missing_match_keys');
  });
  test('a click-id-only event with extras present still carries them (they enrich, the click id is the key)', () => {
    const ev = buildEvent({ conversionType: 'qualified_lead', eventTimestamp: recentTs(), transactionId: 't1', ...base, email: null, fbp: 'fb.1.1.2' });
    expect(ev.user_data).toMatchObject({ fbp: 'fb.1.1.2', fn: ['h:joann'], external_id: ['h:cust-1'] });
  });
  test('a consent-stripped candidate (extras nulled by data-manager) emits no personal keys', () => {
    const stripped = { ...base, email: null, firstName: null, lastName: null, city: null, state: null, zip: null, externalId: null, consentSuppressed: true, fbp: 'fb.1.1.2' };
    expect(buildUserData(stripped, 1)).toEqual({ fbp: 'fb.1.1.2' });
    expect(skipReason({ ...stripped, fbp: null, conversionType: 'qualified_lead', eventTimestamp: recentTs() })).toBe('consent_suppressed');
  });
  test('match-key summary records presence only', () => {
    expect(MetaCapi._private.matchKeySummary(base)).toMatchObject({ email: true, name: true, zip: true, city: true, state: true, externalId: true });
  });
});

describe('test records (owner 2026-11-19)', () => {
  test('an internal test record is skipped with its own reason, before anything else', () => {
    expect(skipReason(lead({ internalTest: true }))).toBe('internal_test');
    expect(skipReason(lead({ internalTest: true, email: null, phone: null, fbp: null }))).toBe('internal_test');
  });

  test('upload skips test records and reports the reason; real ones go out', async () => {
    process.env.META_CAPI_ALLOW_UPLOADS = 'true';
    mockCollect.mockResolvedValue([lead({ transactionId: 'waves_qualified_lead:T1', internalTest: true }), lead()]);
    global.fetch = jest.fn(() => Promise.resolve({ ok: true, json: () => Promise.resolve({ events_received: 1 }) }));
    const r = await MetaCapi.uploadConversions({ conversionType: 'qualified_lead', validateOnly: false });
    expect(r.skipped).toEqual([{ event_id: 'waves_qualified_lead:T1', reason: 'internal_test' }]);
    expect(r.sent).toBe(1);
    const body = JSON.parse(global.fetch.mock.calls[0][1].body);
    expect(body.data.map((e) => e.event_id)).toEqual(['waves_qualified_lead:L1']);
  });

  test('readiness counts test records apart from the eligible ones', async () => {
    mockCollect.mockResolvedValue([lead({ transactionId: 'waves_qualified_lead:T1', internalTest: true }), lead()]);
    const r = await MetaCapi.buildReadiness();
    expect(r.conversions.qualified_lead.candidates).toMatchObject({ total: 2, eligible: 1, internalTest: 1 });
  });

  test('Meta CAPI still uploads call-originated qualified leads (Google web-only partition does not drop Meta calls)', async () => {
    process.env.META_CAPI_ALLOW_UPLOADS = 'true';
    const callLead = lead({ transactionId: 'waves_qualified_lead:CALL1', callOriginated: true });
    expect(skipReason(callLead)).toBeNull();
    mockCollect.mockResolvedValue([callLead]);
    global.fetch = jest.fn(() => Promise.resolve({ ok: true, json: () => Promise.resolve({ events_received: 1 }) }));
    const r = await MetaCapi.uploadConversions({ conversionType: 'qualified_lead', validateOnly: false });
    expect(r.sent).toBe(1);
    expect(r.skipped).toEqual([]);
  });
});
