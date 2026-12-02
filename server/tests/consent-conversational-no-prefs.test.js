/**
 * Consent validator — missing notification_prefs row vs conversational replies.
 *
 * Pins the rule that a missing prefs row never blocks a transactional
 * conversational REPLY: STOP handling upserts a prefs row with
 * sms_enabled=false, so a real opt-out is always caught by the sms_enabled
 * gate, never by row absence. Customers created through paths that don't
 * seed notification_prefs were previously stranded as NO_CONSENT_RECORD on
 * manual replies from Communications / tech Messages.
 *
 * Reply evidence (contactState.hasInboundHistory — a prior inbound sms_log
 * row from this phone, loaded only when the decision depends on it) is
 * required for non-lead audiences: purpose 'conversational' is reused by
 * flows that can START a thread, and a cold outbound to a no-row recipient
 * must not bypass consent. The exception also requires positively loaded
 * suppression state — a pre-customer STOP lives only in
 * messaging_suppression, so an unknown suppression lookup must return the
 * retryable code, never grant the send (Codex P1s on PR #3057).
 */

jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const { resolvePolicy } = require('../services/messaging/policy');
const { checkConsentForPurpose } = require('../services/messaging/validators/consent');

const smsInput = (overrides = {}) => ({
  to: '+19415550100',
  body: 'x',
  channel: 'sms',
  audience: 'customer',
  purpose: 'conversational',
  customerId: 'c1',
  ...overrides,
});

describe('conversational sends with NO notification_prefs row', () => {
  test('customer who has texted in (inbound history): allowed — a missing row is not an opt-out', async () => {
    const policy = resolvePolicy('customer', 'conversational');
    const res = await checkConsentForPurpose(
      smsInput(),
      policy,
      { prefs: null, customer: { id: 'c1' }, lookupFailed: false, hasInboundHistory: true, suppressionLoaded: true },
    );
    expect(res).toEqual({ ok: true });
  });

  test('KNOWN customer with NO inbound history: allowed — missing row = table defaults (owner ruling 2026-08-25)', async () => {
    const policy = resolvePolicy('customer', 'conversational');
    const res = await checkConsentForPurpose(
      smsInput(),
      policy,
      { prefs: null, customer: { id: 'c1' }, lookupFailed: false, hasInboundHistory: false, suppressionLoaded: true },
    );
    expect(res).toEqual({ ok: true });
  });

  test('UNKNOWN recipient (no customer record) with no inbound history: cold-start still blocks as NO_CONSENT_RECORD', async () => {
    const policy = resolvePolicy('customer', 'conversational');
    const res = await checkConsentForPurpose(
      smsInput(),
      policy,
      { prefs: null, customer: null, lookupFailed: false, hasInboundHistory: false, suppressionLoaded: true },
    );
    expect(res.ok).toBe(false);
    expect(res.code).toBe('NO_CONSENT_RECORD');
  });

  test('suppression lookup failed: exception refuses to fire — retryable CONSENT_LOOKUP_FAILED, never a send', async () => {
    const policy = resolvePolicy('customer', 'conversational');
    const res = await checkConsentForPurpose(
      smsInput(),
      policy,
      {
        prefs: null,
        customer: { id: 'c1' },
        lookupFailed: false,
        hasInboundHistory: true,
        suppressionLookupFailed: true,
      },
    );
    expect(res.ok).toBe(false);
    expect(res.code).toBe('CONSENT_LOOKUP_FAILED');
  });

  test('suppression state never loaded (e.g. table missing): exception refuses to fire too', async () => {
    const policy = resolvePolicy('customer', 'conversational');
    const res = await checkConsentForPurpose(
      smsInput(),
      policy,
      { prefs: null, customer: { id: 'c1' }, lookupFailed: false, hasInboundHistory: true },
    );
    expect(res.ok).toBe(false);
    expect(res.code).toBe('CONSENT_LOOKUP_FAILED');
  });

  test('lead audience: allowed without inbound evidence once suppression state is positively loaded', async () => {
    const policy = resolvePolicy('lead', 'conversational');
    const res = await checkConsentForPurpose(
      smsInput({ audience: 'lead', customerId: undefined }),
      policy,
      { prefs: null, customer: null, lookupFailed: false, hasInboundHistory: false, suppressionLoaded: true },
    );
    expect(res).toEqual({ ok: true });
  });

  test('lead and applicant audiences without loaded suppression state fail closed (retryable CONSENT_LOOKUP_FAILED)', async () => {
    const leadPolicy = resolvePolicy('lead', 'conversational');
    const leadConv = await checkConsentForPurpose(
      smsInput({ audience: 'lead', customerId: undefined }),
      leadPolicy,
      { prefs: null, customer: null, lookupFailed: false, hasInboundHistory: false, suppressionLookupFailed: true },
    );
    expect(leadConv).toMatchObject({ ok: false, code: 'CONSENT_LOOKUP_FAILED', retryable: true });

    const missedCallPolicy = resolvePolicy('lead', 'missed_call_followup');
    const leadTx = await checkConsentForPurpose(
      smsInput({
        audience: 'lead',
        purpose: 'missed_call_followup',
        customerId: undefined,
        consentBasis: { status: 'transactional_allowed', source: 'missed_call_text_back' },
      }),
      missedCallPolicy,
      { prefs: null, customer: null, lookupFailed: false, hasInboundHistory: false, suppressionLookupFailed: true },
    );
    expect(leadTx).toMatchObject({ ok: false, code: 'CONSENT_LOOKUP_FAILED', retryable: true });

    const appPolicy = resolvePolicy('applicant', 'application_received');
    const applicantRes = await checkConsentForPurpose(
      smsInput({
        audience: 'applicant',
        purpose: 'application_received',
        customerId: undefined,
        consentBasis: { status: 'transactional_allowed', source: 'recruiting_comms' },
      }),
      appPolicy,
      { prefs: null, customer: null, lookupFailed: false },
    );
    expect(applicantRes).toMatchObject({ ok: false, code: 'CONSENT_LOOKUP_FAILED', retryable: true });
  });

  test('non-conversational purpose to a KNOWN customer: allowed via table defaults once suppression state is loaded', async () => {
    const policy = resolvePolicy('customer', 'billing');
    const res = await checkConsentForPurpose(
      smsInput({ purpose: 'billing' }),
      policy,
      { prefs: null, customer: { id: 'c1' }, lookupFailed: false, hasInboundHistory: false, suppressionLoaded: true },
    );
    expect(res).toEqual({ ok: true });
  });

  test('non-conversational purpose to a KNOWN customer WITHOUT loaded suppression state: retryable, never a send', async () => {
    const policy = resolvePolicy('customer', 'billing');
    const res = await checkConsentForPurpose(
      smsInput({ purpose: 'billing' }),
      policy,
      { prefs: null, customer: { id: 'c1' }, lookupFailed: false, hasInboundHistory: true },
    );
    expect(res.ok).toBe(false);
    expect(res.code).toBe('CONSENT_LOOKUP_FAILED');
  });

  test('non-conversational purpose to an UNKNOWN recipient still requires a prefs row', async () => {
    const policy = resolvePolicy('customer', 'billing');
    const res = await checkConsentForPurpose(
      smsInput({ purpose: 'billing' }),
      policy,
      { prefs: null, customer: null, lookupFailed: false, hasInboundHistory: true, suppressionLoaded: true },
    );
    expect(res.ok).toBe(false);
    expect(res.code).toBe('NO_CONSENT_RECORD');
  });

  test('marketing purpose to a KNOWN no-row customer: defaults do NOT bypass the marketing consentBasis gate', async () => {
    const policy = resolvePolicy('customer', 'marketing');
    const res = await checkConsentForPurpose(
      smsInput({ purpose: 'marketing' }),
      policy,
      { prefs: null, customer: { id: 'c1' }, lookupFailed: false, suppressionLoaded: true },
    );
    expect(res.ok).toBe(false);
    expect(res.code).toBe('NO_MARKETING_CONSENT');
  });

  test('marketing purpose with a manufactured opted_in basis but NULL stored flag → NO_MARKETING_CONSENT (stored opt-in is required centrally)', async () => {
    const policy = resolvePolicy('customer', 'retention');
    const res = await checkConsentForPurpose(
      smsInput({
        purpose: 'retention',
        consentBasis: { status: 'opted_in', source: 'customer_retention_preferences', capturedAt: '2026-08-01T00:00:00Z' },
      }),
      policy,
      { prefs: { sms_enabled: true, seasonal_tips: null }, customer: { id: 'c1' }, lookupFailed: false, suppressionLoaded: true },
    );
    expect(res.ok).toBe(false);
    expect(res.code).toBe('NO_MARKETING_CONSENT');
  });

  test('promotions opt-in alone (marketing_offers=true, seasonal_tips NULL) satisfies purpose "marketing"', async () => {
    const policy = resolvePolicy('customer', 'marketing');
    const res = await checkConsentForPurpose(
      smsInput({
        purpose: 'marketing',
        consentBasis: { status: 'opted_in', source: 'notification_prefs.marketing_offers', capturedAt: '2026-08-01T00:00:00Z' },
      }),
      policy,
      { prefs: { sms_enabled: true, seasonal_tips: null, marketing_offers: true }, customer: { id: 'c1' }, lookupFailed: false, suppressionLoaded: true },
    );
    expect(res).toEqual({ ok: true });
  });

  test('marketing purpose with stored seasonal_tips=true AND an opted_in basis → allowed', async () => {
    const policy = resolvePolicy('customer', 'retention');
    const res = await checkConsentForPurpose(
      smsInput({
        purpose: 'retention',
        consentBasis: { status: 'opted_in', source: 'notification_prefs.seasonal_tips', capturedAt: '2026-08-01T00:00:00Z' },
      }),
      policy,
      { prefs: { sms_enabled: true, seasonal_tips: true }, customer: { id: 'c1' }, lookupFailed: false, suppressionLoaded: true },
    );
    expect(res).toEqual({ ok: true });
  });

  test('a real opt-out (sms_enabled=false on the prefs row) still blocks conversational', async () => {
    const policy = resolvePolicy('customer', 'conversational');
    const res = await checkConsentForPurpose(
      smsInput(),
      policy,
      { prefs: { sms_enabled: false }, customer: { id: 'c1' }, lookupFailed: false },
    );
    expect(res.ok).toBe(false);
    expect(res.code).toBe('SMS_OPTED_OUT');
  });

  test('a failed consent lookup still fails closed (CONSENT_LOOKUP_FAILED outranks the exception)', async () => {
    const policy = resolvePolicy('customer', 'conversational');
    const res = await checkConsentForPurpose(
      smsInput(),
      policy,
      { prefs: null, customer: null, lookupFailed: true, hasInboundHistory: true },
    );
    expect(res.ok).toBe(false);
    expect(res.code).toBe('CONSENT_LOOKUP_FAILED');
  });
});

describe('loadContactState — inbound-history evidence', () => {
  const db = require('../models/db');
  const { loadContactState } = require('../services/messaging/validators/consent');

  let smsLogQueried;
  let smsLogPhones;

  const mockDb = ({ prefs = null, customer = null, inboundRow = null, inboundThrows = false }) => {
    smsLogQueried = false;
    smsLogPhones = null;
    db.mockImplementation((table) => {
      if (table === 'notification_prefs') {
        return { where: () => ({ first: async () => prefs }) };
      }
      if (table === 'customers') {
        return { where: () => ({ first: async () => customer }) };
      }
      if (table === 'sms_log') {
        smsLogQueried = true;
        return {
          where: () => ({
            whereIn: (_col, phones) => {
              smsLogPhones = phones;
              return {
                first: async () => {
                  if (inboundThrows) throw new Error('boom');
                  return inboundRow;
                },
              };
            },
          }),
        };
      }
      throw new Error(`unexpected table ${table}`);
    });
  };

  const baseInput = { customerId: 'c1', to: '+19415550100', audience: 'customer', purpose: 'conversational' };

  test('prefs row missing + prior inbound sms_log row → hasInboundHistory true', async () => {
    mockDb({ customer: { id: 'c1', phone: '+19415550100' }, inboundRow: { id: 's1' } });
    const state = await loadContactState(baseInput);
    expect(state.hasInboundHistory).toBe(true);
    expect(state.lookupFailed).toBe(false);
  });

  test('prefs row missing + no inbound row → hasInboundHistory false', async () => {
    mockDb({ customer: { id: 'c1', phone: '+19415550100' }, inboundRow: null });
    const state = await loadContactState(baseInput);
    expect(state.hasInboundHistory).toBe(false);
    expect(state.lookupFailed).toBe(false);
  });

  test('prefs row present → the inbound-history query never runs', async () => {
    mockDb({ prefs: { sms_enabled: true }, customer: { id: 'c1', phone: '+19415550100' }, inboundThrows: true });
    const state = await loadContactState(baseInput);
    expect(smsLogQueried).toBe(false);
    expect(state.hasInboundHistory).toBe(false);
    expect(state.prefs).toEqual({ sms_enabled: true });
  });

  test('lead audience → the inbound-history query never runs (evidence not required)', async () => {
    mockDb({ customer: null, inboundThrows: true });
    const state = await loadContactState({ ...baseInput, customerId: undefined, audience: 'lead' });
    expect(smsLogQueried).toBe(false);
    expect(state.hasInboundHistory).toBe(false);
    expect(state.lookupFailed).toBe(false);
  });

  test('non-conversational purpose → the inbound-history query never runs', async () => {
    mockDb({ customer: { id: 'c1', phone: '+19415550100' }, inboundThrows: true });
    const state = await loadContactState({ ...baseInput, purpose: 'billing' });
    expect(smsLogQueried).toBe(false);
    expect(state.hasInboundHistory).toBe(false);
  });

  test('inbound-history query error → lookupFailed true (retryable, not a definitive denial)', async () => {
    mockDb({ customer: { id: 'c1', phone: '+19415550100' }, inboundThrows: true });
    const state = await loadContactState(baseInput);
    expect(state.hasInboundHistory).toBe(false);
    expect(state.lookupFailed).toBe(true);
  });

  test('formatted phones are queried in BOTH raw and canonical E.164 forms', async () => {
    mockDb({ customer: { id: 'c1', phone: '+1 941 555 0100' }, inboundRow: { id: 's1' } });
    await loadContactState({ ...baseInput, to: '(941) 555-0100' });
    expect(smsLogPhones).toEqual(expect.arrayContaining([
      '(941) 555-0100', '+19415550100', '+1 941 555 0100',
    ]));
  });

  test("customer phone that is a DIFFERENT number than input.to contributes NO evidence candidates", async () => {
    mockDb({ customer: { id: 'c1', phone: '+44 20 7946 0958' }, inboundRow: { id: 's1' } });
    await loadContactState({ ...baseInput, to: '(941) 555-0100' });
    expect(smsLogPhones).toEqual(expect.arrayContaining(['(941) 555-0100', '+19415550100']));
    expect(smsLogPhones).not.toEqual(expect.arrayContaining(['+44 20 7946 0958']));
    expect(smsLogPhones).not.toEqual(expect.arrayContaining(['+442079460958']));
  });
});

describe('loadSuppressionState — positive-load marker and canonical matching', () => {
  const db = require('../models/db');
  const { loadSuppressionState } = require('../services/messaging/validators/suppression');

  let suppressionPhones;

  const mockSuppressionDb = ({ row = null, throws = null }) => {
    suppressionPhones = null;
    db.mockImplementation(() => ({
      whereIn: (_col, phones) => {
        suppressionPhones = phones;
        return {
          where: () => ({
            first: async () => {
              if (throws) throw throws;
              return row;
            },
          }),
        };
      },
    }));
  };

  test('transient lookup error stamps suppressionLookupFailed, suppressionLoaded stays unset', async () => {
    mockSuppressionDb({ throws: new Error('connection terminated') });
    const state = await loadSuppressionState({ to: '+19415550100' }, { prefs: null });
    expect(state.suppressionLookupFailed).toBe(true);
    expect(state.suppressionLoaded).toBeUndefined();
    expect(state.suppression).toBeUndefined();
  });

  test('missing-table error fails open for legacy paths but never sets suppressionLoaded', async () => {
    mockSuppressionDb({ throws: new Error('relation "messaging_suppression" does not exist') });
    const state = await loadSuppressionState({ to: '+19415550100' }, { prefs: null });
    expect(state.suppressionLookupFailed).toBeUndefined();
    expect(state.suppressionLoaded).toBeUndefined();
  });

  test('42P01 error code fails open without the flags even with a nonstandard message', async () => {
    const err = new Error('some driver wording');
    err.code = '42P01';
    mockSuppressionDb({ throws: err });
    const state = await loadSuppressionState({ to: '+19415550100' }, { prefs: null });
    expect(state.suppressionLookupFailed).toBeUndefined();
    expect(state.suppressionLoaded).toBeUndefined();
  });

  test('an error merely MENTIONING the table (permission denied) still stamps the failure flag', async () => {
    mockSuppressionDb({ throws: new Error('permission denied for table messaging_suppression') });
    const state = await loadSuppressionState({ to: '+19415550100' }, { prefs: null });
    expect(state.suppressionLookupFailed).toBe(true);
    expect(state.suppressionLoaded).toBeUndefined();
  });

  test('successful lookup sets suppressionLoaded and lands the active row', async () => {
    const row = { phone: '+19415550100', reason: 'opt_out_keyword', active: true };
    mockSuppressionDb({ row });
    const state = await loadSuppressionState({ to: '+19415550100' }, { prefs: null });
    expect(state.suppression).toEqual(row);
    expect(state.suppressionLoaded).toBe(true);
    expect(state.suppressionLookupFailed).toBeUndefined();
  });

  test('clean no-row lookup also sets suppressionLoaded (positively empty)', async () => {
    mockSuppressionDb({ row: null });
    const state = await loadSuppressionState({ to: '+19415550100' }, { prefs: null });
    expect(state.suppression).toBeUndefined();
    expect(state.suppressionLoaded).toBe(true);
  });

  test('formatted destination queries BOTH raw and canonical E.164 suppression keys', async () => {
    mockSuppressionDb({ row: null });
    await loadSuppressionState({ to: '+44 20 7946 0958' }, { prefs: null });
    expect(suppressionPhones).toEqual(expect.arrayContaining([
      '+44 20 7946 0958', '+442079460958',
    ]));
  });
});
