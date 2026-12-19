'use strict';

const mockState = {
  leadSmsPrior: null,
  leadRow: { id: '00000000-0000-4000-8000-0000000000d1', phone: '+19415550101', extracted_data: {} },
  bounceSmsRow: null,
  bounceClaimRow: null,
  autoReplyPriorVoicemail: null,
  autoReplyVoicemailClaim: null,
  autoReplyVoicemailError: false,
  recentLeadClaim: null,
  phoneLocks: [],
  updates: [],
  inserts: [],
  deletes: [],
};

function resetState() {
  Object.assign(mockState, {
    leadSmsPrior: null,
    leadRow: { id: '00000000-0000-4000-8000-0000000000d1', phone: '+19415550101', extracted_data: {} },
    bounceSmsRow: null,
    bounceClaimRow: null,
    autoReplyPriorVoicemail: null,
    autoReplyVoicemailClaim: null,
    autoReplyVoicemailError: false,
    recentLeadClaim: null,
    phoneLocks: [],
    updates: [],
    inserts: [],
    deletes: [],
  });
}

function makeQuery(table) {
  const filters = [];
  const q = {
    where(...args) {
      if (typeof args[0] === 'function') { args[0].call(q, q); return q; }
      filters.push(args);
      return q;
    },
    orWhere(...args) {
      if (typeof args[0] === 'function') args[0].call(q, q);
      else filters.push(args);
      return q;
    },
    whereIn(...args) { filters.push(args); return q; },
    whereNotIn(...args) { filters.push(args); return q; },
    whereNull(...args) { filters.push(args); return q; },
    whereNotNull(...args) { filters.push(args); return q; },
    whereRaw(...args) { filters.push(args); return q; },
    orWhereRaw(...args) { filters.push(args); return q; },
    modify(fn) { fn(q); return q; },
    orderBy() { return q; },
    onConflict() { return q; },
    ignore() { return q; },
    returning() { return q; },
    insert(payload) { mockState.inserts.push({ table, payload }); return q; },
    update(payload) { mockState.updates.push({ table, payload, filters }); return Promise.resolve(1); },
    del() { mockState.deletes.push({ table }); return Promise.resolve(1); },
    then(resolve, reject) { return Promise.resolve([{ id: 'row-1', phone: '+19415550101' }]).then(resolve, reject); },
    first() {
      if (table === 'leads') {
        return Promise.resolve(mockState.leadRow);
      }
      if (table === 'voicemail_sms_claims') {
        if (mockState.bounceClaimRow) return Promise.resolve(mockState.bounceClaimRow);
        if (mockState.autoReplyVoicemailError) return Promise.reject(new Error('db_down'));
        return Promise.resolve(mockState.autoReplyVoicemailClaim);
      }
      if (table === 'lead_auto_reply_sends') {
        return Promise.resolve(mockState.recentLeadClaim);
      }
      if (table === 'sms_log') {
        if (mockState.bounceSmsRow) return Promise.resolve(mockState.bounceSmsRow);
        const hasType = (t) => filters.some(([a]) => a && typeof a === 'object' && a.message_type === t);
        if (hasType('voicemail_quote_link')) {
          const hasDirection = filters.some(([a]) => a && typeof a === 'object' && a.direction === 'outbound');
          if (hasDirection) {
            if (mockState.autoReplyVoicemailError) return Promise.reject(new Error('db_down'));
            return Promise.resolve(mockState.autoReplyPriorVoicemail);
          }
          return Promise.resolve(mockState.leadSmsPrior);
        }
        return Promise.resolve(null);
      }
      return Promise.resolve(null);
    },
  };
  return q;
}

const mockDb = jest.fn((table) => makeQuery(table));
mockDb.raw = jest.fn((sql, bindings) => ({ __raw: sql, bindings }));
mockDb.transaction = jest.fn(async (fn) => {
  const trx = (table) => makeQuery(table);
  trx.raw = jest.fn((sql, bindings) => ({ __raw: sql, bindings }));
  trx.isTransaction = true;
  return fn(trx);
});

const mockSendCustomerMessage = jest.fn(async () => ({
  sent: true,
  providerMessageId: 'SM00000000000000000000000000000001',
}));
const mockRenderSmsTemplate = jest.fn(async (key, vars) => `Hi ${vars.first_name}, template ${key}: ${vars.quote_url || ''}`);
const mockCreateShortCode = jest.fn(async () => ({ code: 'test1', shortUrl: 'https://portal.wavespestcontrol.com/l/test1' }));
const mockMintLeadPrefillToken = jest.fn(() => 'tok-test');

jest.mock('../models/db', () => mockDb);
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/messaging/send-customer-message', () => ({
  sendCustomerMessage: (...args) => mockSendCustomerMessage(...args),
  normalizeRecipient: (p) => p,
  classifyDeliveryCertainty: (r) => (r?.deliveryOutcome === 'not_sent' ? 'not_sent' : 'unknown'),
}));
jest.mock('../services/sms-template-renderer', () => ({
  renderSmsTemplate: (...args) => mockRenderSmsTemplate(...args),
}));
jest.mock('../services/messaging/validators/line-type', () => ({
  readCachedLineType: jest.fn(async () => ({ state: 'hit', lineType: 'mobile' })),
  cacheLineType: jest.fn(async () => {}),
  lookupLineType: jest.fn(async () => 'mobile'),
  NON_SMS_LINE_TYPES: new Set(['landline', 'fixedVoip']),
}));
jest.mock('../utils/lead-prefill-token', () => ({ mintLeadPrefillToken: (...args) => mockMintLeadPrefillToken(...args) }));
jest.mock('../services/short-url', () => ({ createShortCode: (...args) => mockCreateShortCode(...args) }));
jest.mock('../services/messaging/auto-text-holds', () => ({
  autoTextHoldReason: jest.fn(async () => null),
  deliveredTexts: jest.fn((conn) => conn('sms_log')),
}));
jest.mock('../config/twilio-numbers', () => ({
  getOutboundNumber: () => '+19415550100',
  isInternalNumber: () => false,
}));
jest.mock('../utils/customer-comms-lock', () => ({
  withSmsConsentLock: async (_db, _key, fn) => fn(mockDb),
  lockSmsPhone: async (_trx, phone) => { mockState.phoneLocks.push(phone); },
}));

process.env.GATE_VOICEMAIL_LEAD_SMS = 'true';
process.env.GATE_VOICEMAIL_TEXT_CALLER_ONLY = 'true';

const { countSegments } = require('../services/messaging/segment-counter');
const { sendVoicemailQuoteLink, handleUndeliveredQuoteLink } = require('../services/voicemail-lead-sms');
const { sendLeadAutoReplyOnce, claimLeadFirstTouch, hasRecentVoicemailText } = require('../services/lead-auto-reply');

const PHONE = '+19415550101';
const OTHER_PHONE = '+19415550199';
const LEAD_ID = '00000000-0000-4000-8000-0000000000d1';

beforeEach(() => {
  jest.clearAllMocks();
  resetState();
  process.env.GATE_VOICEMAIL_TEXT_CALLER_ONLY = 'true';
  mockRenderSmsTemplate.mockImplementation(async (key, vars) => `Hi ${vars.first_name}, template ${key}: ${vars.quote_url || ''}`);
  mockSendCustomerMessage.mockResolvedValue({ sent: true, providerMessageId: 'SM00000000000000000000000000000001' });
});

describe('PR B1: Voicemail SMS variants (address-heard & WDO inspection)', () => {
  const baseCall = { id: 'call-1', twilio_call_sid: 'CA00000000000000000000000000000001', direction: 'inbound', from_phone: PHONE };
  const validV2 = (over = {}) => ({
    status: 'valid',
    extraction: {
      caller: { relationship_to_property: 'homeowner', ...(over.caller || {}) },
      property: { service_address: { street_line_1: '104 Oak Way', ...(over.address || {}) } },
      service_request: {
        primary_service_category: 'pest_general',
        service_intent: 'new_service',
        secondary_categories: [],
        specific_service_name: null,
        ...(over.service_request || {}),
      },
    },
  });

  test('validated V2 address-heard voicemail sends 1-segment GSM-7 confirmation without minting a quote link and logs accurate timeline copy', async () => {
    const res = await sendVoicemailQuoteLink({
      leadId: LEAD_ID,
      extracted: { first_name: 'Sam', matched_service: 'Pest Control' },
      call: baseCall,
      phone: PHONE,
      v2Result: validV2(),
    });
    expect(res).toEqual({ sent: true });
    expect(mockCreateShortCode).not.toHaveBeenCalled();
    const sentBody = mockSendCustomerMessage.mock.calls[0][0].body;
    expect(sentBody).toBe("Hi Sam, it's Waves. Got your pest control message for 104 Oak Way (reply if wrong). Our office will follow up soon. Reply STOP to opt out.");
    expect(sentBody.length).toBeLessThanOrEqual(155);
    expect(countSegments(sentBody)).toMatchObject({ encoding: 'GSM_7', segmentCount: 1 });
    expect(sentBody).not.toMatch(/[\u2013\u2014]/);
    const activity = mockState.inserts.find((i) => i.table === 'lead_activities');
    expect(activity.payload.description).toContain('address confirmation text');
    expect(activity.payload.description).not.toContain('quote link');
  });

  test('never discloses street OR bearer prefill link to unverified callback, +65 international number, or missing caller ID', async () => {
    process.env.GATE_VOICEMAIL_TEXT_CALLER_ONLY = 'false';
    const res = await sendVoicemailQuoteLink({
      leadId: LEAD_ID,
      extracted: { first_name: 'Sam', matched_service: 'Pest Control' },
      call: baseCall,
      phone: OTHER_PHONE,
      v2Result: validV2(),
    });
    expect(res).toEqual({ sent: true });
    const sentBody = mockSendCustomerMessage.mock.calls[0][0].body;
    expect(sentBody).not.toContain('104 Oak Way');
    expect(sentBody).toContain('Our office will follow up soon.');
    expect(mockMintLeadPrefillToken).not.toHaveBeenCalled();
    expect(mockCreateShortCode).not.toHaveBeenCalled();

    // 10-digit non-US international number (+6595550100) is rejected before claiming under both gate settings.
    mockSendCustomerMessage.mockClear();
    const sgDest = await sendVoicemailQuoteLink({
      leadId: LEAD_ID,
      extracted: { first_name: 'Sam', matched_service: 'Pest Control' },
      call: { ...baseCall, from_phone: '+6595550100' },
      phone: '+6595550100',
      v2Result: validV2(),
    });
    expect(sgDest).toEqual({ sent: false, skipped: 'missing_input' });
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();

    // Caller-only routing never mints another lead's prefill token when stored leads.phone differs from caller ID.
    process.env.GATE_VOICEMAIL_TEXT_CALLER_ONLY = 'true';
    mockState.leadRow = { id: LEAD_ID, phone: OTHER_PHONE, extracted_data: {} };
    mockSendCustomerMessage.mockClear();
    mockMintLeadPrefillToken.mockClear();
    const mismatchLead = await sendVoicemailQuoteLink({
      leadId: LEAD_ID,
      extracted: { first_name: 'Sam', matched_service: 'Pest Control' },
      call: baseCall,
      phone: OTHER_PHONE,
    });
    expect(mismatchLead).toEqual({ sent: true });
    expect(mockMintLeadPrefillToken).not.toHaveBeenCalled();
    expect(mockRenderSmsTemplate).toHaveBeenLastCalledWith(
      'voicemail_quote_link',
      expect.objectContaining({ quote_url: 'https://portal.wavespestcontrol.com/quote' }),
      expect.any(Object),
    );
    mockState.leadRow = { id: LEAD_ID, phone: PHONE, extracted_data: {} };

    mockSendCustomerMessage.mockClear();
    const sgOn = await sendVoicemailQuoteLink({
      leadId: LEAD_ID,
      extracted: { first_name: 'Sam', matched_service: 'Pest Control' },
      call: { ...baseCall, from_phone: '+6595550100' },
      phone: '+6595550100',
      v2Result: validV2(),
    });
    expect(sgOn).toEqual({ sent: false, skipped: 'no_caller_number' });
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();

    // Overlong unprefixed international number (00449415550101) is rejected instead of truncating to +19415550101.
    process.env.GATE_VOICEMAIL_TEXT_CALLER_ONLY = 'false';
    mockSendCustomerMessage.mockClear();
    const overlong = await sendVoicemailQuoteLink({
      leadId: LEAD_ID,
      extracted: { first_name: 'Sam', matched_service: 'Pest Control' },
      call: { ...baseCall, from_phone: '00449415550101' },
      phone: '00449415550101',
      v2Result: validV2(),
    });
    expect(overlong).toEqual({ sent: false, skipped: 'missing_input' });
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();

    // Missing caller ID fails closed: no street and no bearer prefill token.
    process.env.GATE_VOICEMAIL_TEXT_CALLER_ONLY = 'false';
    const noCaller = await sendVoicemailQuoteLink({
      leadId: LEAD_ID,
      extracted: { first_name: 'Sam', matched_service: 'Pest Control' },
      call: { id: 'call-2', twilio_call_sid: 'CA00000000000000000000000000000002', direction: 'inbound' },
      phone: PHONE,
    });
    expect(noCaller).toEqual({ sent: true });
    expect(mockMintLeadPrefillToken).not.toHaveBeenCalled();
    expect(mockCreateShortCode).not.toHaveBeenCalled();
    expect(mockRenderSmsTemplate).toHaveBeenLastCalledWith(
      'voicemail_quote_link',
      expect.objectContaining({ quote_url: 'https://portal.wavespestcontrol.com/quote' }),
      expect.any(Object),
    );
  });

  test('new variants honor frozen statedAddress, reject contradictory realtor/WDO treatment intent, and ignore V1-only data', async () => {
    // V1-only address without valid V2 falls back to normal quote link (not address_heard).
    await sendVoicemailQuoteLink({
      leadId: LEAD_ID,
      extracted: { first_name: 'Sam', matched_service: 'WDO Inspection', address_line1: '104 Oak Way' },
      call: baseCall,
      phone: PHONE,
    });
    expect(mockCreateShortCode).toHaveBeenCalledTimes(1);

    // Frozen statedAddress=null prevents repeating a Google-normalized v2Result street the caller never spoke.
    mockSendCustomerMessage.mockClear();
    mockCreateShortCode.mockClear();
    await sendVoicemailQuoteLink({
      leadId: LEAD_ID,
      extracted: { first_name: 'Sam', matched_service: 'Pest Control' },
      call: baseCall,
      phone: PHONE,
      v2Result: validV2({ address: { street_line_1: '999 Google Corrected Blvd' } }),
      statedAddress: null,
    });
    expect(mockCreateShortCode).toHaveBeenCalledTimes(1);
    expect(mockSendCustomerMessage.mock.calls[0][0].body).not.toContain('999 Google Corrected Blvd');

    // Realtor asking for regular pest control (new_service) or WDO treatment (new_service) MUST NOT trigger inspection copy.
    mockSendCustomerMessage.mockClear();
    mockCreateShortCode.mockClear();
    await sendVoicemailQuoteLink({
      leadId: LEAD_ID,
      extracted: { first_name: 'Sam', matched_service: 'Pest Control' },
      call: baseCall,
      phone: PHONE,
      v2Result: validV2({
        caller: { relationship_to_property: 'real_estate_agent' },
        address: { street_line_1: null },
        service_request: { primary_service_category: 'pest_general', service_intent: 'new_service' },
      }),
    });
    expect(mockCreateShortCode).toHaveBeenCalledTimes(1);

    mockSendCustomerMessage.mockClear();
    mockCreateShortCode.mockClear();
    await sendVoicemailQuoteLink({
      leadId: LEAD_ID,
      extracted: { first_name: 'Sam', matched_service: 'WDO Treatment' },
      call: baseCall,
      phone: PHONE,
      v2Result: validV2({
        address: { street_line_1: null },
        service_request: { primary_service_category: 'wdo', service_intent: 'new_service' },
      }),
    });
    expect(mockCreateShortCode).toHaveBeenCalledTimes(1);
  });

  test('unrestricted long service text with caller-only off still fits strictly 1-segment GSM-7', async () => {
    process.env.GATE_VOICEMAIL_TEXT_CALLER_ONLY = 'false';
    const res = await sendVoicemailQuoteLink({
      leadId: LEAD_ID,
      extracted: {
        first_name: 'Alexandria',
        matched_service: 'Very Long Custom Unlisted Commercial Industrial Service Request Description For Building Two',
      },
      call: baseCall,
      phone: PHONE,
      v2Result: validV2({ address: { street_line_1: '12345 Long Meadow Plantation Blvd' } }),
    });
    expect(res).toEqual({ sent: true });
    const sentBody = mockSendCustomerMessage.mock.calls[0][0].body;
    expect(sentBody.length).toBeLessThanOrEqual(155);
    expect(countSegments(sentBody)).toMatchObject({ encoding: 'GSM_7', segmentCount: 1 });
  });

  test.each([
    '104 Oak Way visit evil.example',
    '104 Main St Gate 1234',
    '104 Main St foo.bar',
  ])('strict street grammar rejects "%s" (no URLs, TLDs, or access codes echoed)', async (badStreet) => {
    await sendVoicemailQuoteLink({
      leadId: LEAD_ID,
      extracted: { first_name: 'Sam', matched_service: 'Pest Control' },
      call: baseCall,
      phone: PHONE,
      v2Result: validV2({ address: { street_line_1: badStreet } }),
    });
    const sentBody = mockSendCustomerMessage.mock.calls[0][0].body;
    expect(sentBody).not.toContain(badStreet);
    expect(mockCreateShortCode).toHaveBeenCalledTimes(1);
  });

  test('production-shaped V2 real_estate_agent with inspection_only intent routes to inspection copy and logs inspection activity', async () => {
    const res = await sendVoicemailQuoteLink({
      leadId: LEAD_ID,
      extracted: { first_name: 'Sam', matched_service: 'Pest Control' },
      call: baseCall,
      phone: PHONE,
      v2Result: validV2({
        caller: { relationship_to_property: 'real_estate_agent' },
        address: { street_line_1: null },
        service_request: { primary_service_category: 'inspection_only', service_intent: 'inspection_only' },
      }),
    });
    expect(res).toEqual({ sent: true });
    expect(mockCreateShortCode).not.toHaveBeenCalled();
    const sentBody = mockSendCustomerMessage.mock.calls[0][0].body;
    expect(sentBody).toBe("Hi Sam, it's Waves. Got your inspection message. Reply with the address and preferred day, and our office will confirm a time. Reply STOP to opt out.");
    expect(countSegments(sentBody)).toMatchObject({ encoding: 'GSM_7', segmentCount: 1 });
    const activity = mockState.inserts.find((i) => i.table === 'lead_activities');
    expect(activity.payload.description).toContain('inspection follow-up text');
  });

  test('production-shaped V2 primary_service_category=wdo with inspection_only intent routes to inspection copy and respects template kill switch', async () => {
    const res = await sendVoicemailQuoteLink({
      leadId: LEAD_ID,
      extracted: { first_name: 'Sam' },
      call: baseCall,
      phone: PHONE,
      v2Result: validV2({
        address: { street_line_1: null },
        service_request: { primary_service_category: 'wdo', service_intent: 'inspection_only' },
      }),
    });
    expect(res).toEqual({ sent: true });
    expect(mockCreateShortCode).not.toHaveBeenCalled();

    mockRenderSmsTemplate.mockResolvedValueOnce(undefined);
    const disabled = await sendVoicemailQuoteLink({
      leadId: LEAD_ID,
      extracted: { first_name: 'Sam' },
      call: baseCall,
      phone: PHONE,
      v2Result: validV2({
        address: { street_line_1: null },
        service_request: { primary_service_category: 'wdo', service_intent: 'inspection_only' },
      }),
    });
    expect(disabled).toEqual({ sent: false, skipped: 'template_disabled' });
    expect(mockState.deletes.some((d) => d.table === 'voicemail_sms_claims')).toBe(true);
  });

  test('voicemail claim yields under lockSmsPhone when lead_auto_reply_sends already claimed within 24h', async () => {
    mockState.recentLeadClaim = { phone_digits: '9415550101' };
    const res = await sendVoicemailQuoteLink({
      leadId: LEAD_ID,
      extracted: { first_name: 'Sam' },
      call: baseCall,
      phone: PHONE,
      v2Result: validV2(),
    });
    expect(res).toEqual({ sent: false, skipped: 'already_greeted_by_lead_reply' });
    expect(mockState.phoneLocks).toContain(PHONE);
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
  });
});

describe('PR B1: 24h lead_auto_reply_biz and Lead Response Agent dedup after voicemail text/claim', () => {
  const autoArgs = {
    customer: { id: 'cust-1' },
    phoneFormatted: PHONE,
    firstName: 'Sam',
    location: { id: 'loc-1' },
    leadSource: { source: 'website' },
  };

  test('suppresses sendLeadAutoReplyOnce, clears awaiting_service intake seed, and blocks claimLeadFirstTouch when voicemail_sms_claims holds an active 24h claim', async () => {
    mockState.autoReplyVoicemailClaim = { phone: PHONE };
    await sendLeadAutoReplyOnce(autoArgs);
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
    expect(mockState.updates.some((u) => u.table === 'customers' && u.payload.lead_intake_status === null)).toBe(true);

    const agentClaim = await claimLeadFirstTouch(PHONE, 'cust-1');
    expect(agentClaim).toEqual({ claimed: false, phoneDigits: '9415550101' });
  });

  test('suppresses sendLeadAutoReplyOnce and claimLeadFirstTouch when sms_log has voicemail_quote_link within 24h', async () => {
    mockState.autoReplyPriorVoicemail = { id: 'vm-sms-1' };
    await sendLeadAutoReplyOnce(autoArgs);
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();

    const agentClaim = await claimLeadFirstTouch(PHONE, 'cust-1');
    expect(agentClaim).toEqual({ claimed: false, phoneDigits: '9415550101' });
  });

  test('serializes immediate sendLeadAutoReplyOnce claim on lockSmsPhone and rechecks voicemail dedup at provider boundary', async () => {
    mockSendCustomerMessage.mockImplementationOnce(async (input) => {
      mockState.autoReplyVoicemailClaim = { phone: PHONE };
      const check = await input.providerPreSendCheck({ dbi: mockDb });
      expect(check).toMatchObject({ ok: false, code: 'RECENT_VOICEMAIL_TEXT' });
      return { sent: false, blocked: true, deliveryOutcome: 'not_sent', code: check.code };
    });
    await sendLeadAutoReplyOnce(autoArgs);
    expect(mockState.phoneLocks).toContain(PHONE);
    expect(mockSendCustomerMessage).toHaveBeenCalledTimes(1);
  });

  test('fails closed if recent voicemail text lookup errors', async () => {
    mockState.autoReplyVoicemailError = true;
    await expect(hasRecentVoicemailText(PHONE)).resolves.toBe(true);
    await sendLeadAutoReplyOnce(autoArgs);
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
  });

  test('acquires lockSmsPhone inside an existing transaction without nesting', async () => {
    const trx = jest.fn((table) => makeQuery(table));
    trx.isTransaction = true;
    trx.transaction = jest.fn();
    const res = await claimLeadFirstTouch(PHONE, 'cust-1', trx);
    expect(res).toEqual({ claimed: true, phoneDigits: '9415550101' });
    expect(mockState.phoneLocks).toEqual([PHONE]);
    expect(trx.transaction).not.toHaveBeenCalled();
  });

  test('long street fallback drops address_heard label, uncertain provider failure stamps uncertain claim, and bounce reads persisted lead variant', async () => {
    const call = { id: 'call-1', twilio_call_sid: 'CA00000000000000000000000000000001', direction: 'inbound', from_phone: PHONE };
    const v2Long = {
      status: 'valid',
      extraction: {
        caller: { relationship_to_property: 'homeowner' },
        property: { service_address: { street_line_1: '12345 Longbranch Meadowbrook Crestwood Boulevard' } },
        service_request: { primary_service_category: 'pest_general', service_intent: 'new_service', secondary_categories: [], specific_service_name: null },
      },
    };
    const longStreetRes = await sendVoicemailQuoteLink({
      leadId: LEAD_ID,
      extracted: { first_name: 'Sam', matched_service: 'Pest Control' },
      call,
      phone: PHONE,
      v2Result: v2Long,
    });
    expect(longStreetRes).toEqual({ sent: true });
    const longBody = mockSendCustomerMessage.mock.calls[0][0].body;
    expect(longBody.length).toBeLessThanOrEqual(155);
    expect(longBody).not.toContain('Meadowbrook');
    const longNote = mockState.inserts.find((i) => i.table === 'lead_activities');
    expect(longNote.payload.description).toContain('office follow-up text');
    expect(longNote.payload.description).not.toContain('address confirmation text');

    resetState();
    mockSendCustomerMessage.mockResolvedValueOnce({
      sent: false, blocked: false, retryable: true, nextAllowedAt: '2026-12-16T13:00:00Z',
      code: 'PROVIDER_FAILURE', deliveryOutcome: 'uncertain',
    });
    const unc = await sendVoicemailQuoteLink({
      leadId: LEAD_ID,
      extracted: { first_name: 'Sam', matched_service: 'Pest Control' },
      call,
      phone: PHONE,
      v2Result: v2Long,
    });
    expect(unc).toEqual({ sent: false, skipped: 'PROVIDER_FAILURE' });
    expect(mockState.inserts.filter((i) => i.table === 'sms_log')).toHaveLength(0);
    expect(mockState.updates.some((u) => u.table === 'voicemail_sms_claims' && u.payload.outcome === 'uncertain')).toBe(true);

    // Disclaimed caller ID never discloses street or mints bearer prefill token.
    resetState();
    mockSendCustomerMessage.mockClear();
    mockMintLeadPrefillToken.mockClear();
    const disclaimed = await sendVoicemailQuoteLink({
      leadId: LEAD_ID,
      extracted: { first_name: 'Sam', matched_service: 'Pest Control' },
      call,
      phone: PHONE,
      callerIdDisclaimed: true,
      v2Result: {
        status: 'valid',
        extraction: {
          caller: { relationship_to_property: 'homeowner', caller_id_disclaimed: true },
          property: { service_address: { street_line_1: '104 Oak Way' } },
          service_request: { primary_service_category: 'pest_general', service_intent: 'new_service', secondary_categories: [], specific_service_name: null },
        },
      },
    });
    expect(disclaimed).toEqual({ sent: true });
    expect(mockSendCustomerMessage.mock.calls[0][0].body).not.toContain('104 Oak Way');
    expect(mockMintLeadPrefillToken).not.toHaveBeenCalled();

    resetState();
    mockState.bounceSmsRow = { id: 'sms-b1', to_phone: PHONE, metadata: {} };
    mockState.bounceClaimRow = { lead_id: LEAD_ID };
    mockState.leadRow = { id: LEAD_ID, next_follow_up_at: null, extracted_data: { quote_link_sms_variant: 'wdo_inspection' } };
    const bounceRes = await handleUndeliveredQuoteLink({ sid: 'SMbounce1', status: 'undelivered', errorCode: '30006', to: PHONE });
    expect(bounceRes).toEqual({ handled: true, leadId: LEAD_ID });
    expect(mockState.updates.some((u) => u.table === 'voicemail_sms_claims' && u.payload.outcome === 'undelivered')).toBe(true);
    const bounceNote = mockState.inserts.find((i) => i.table === 'lead_activities');
    expect(bounceNote.payload.description).toContain('Inspection follow-up text-back never arrived');
  });
});
