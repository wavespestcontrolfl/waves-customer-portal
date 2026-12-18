'use strict';

const mockState = {
  autoCount24h: 0,
  priorFallback24h: null,
  recentConversation: null,
  humanReplyInFlight: null,
  textCallbackReq: null,
  inboundSmsRows: [],
  callVetoes: { doNotContact: false, smsDeclined: false },
  callVetoError: false,
  handoffReservationId: null,
  whereNotCalls: [],
  capError: false,
  ringRow: null,
  unstartedRow: null,
  competingCall: null,
  customerRow: { phone: '+19415550101' },
  leadText: { id: 'sms-lead-1' },
  claimed: 1,
  updates: [],
  inserts: [],
  lockCalls: [],
  staffCallRingRow: null,
};

function resetState() {
  Object.assign(mockState, {
    autoCount24h: 0,
    priorFallback24h: null,
    recentConversation: null,
    humanReplyInFlight: null,
    textCallbackReq: null,
    inboundSmsRows: [],
    callVetoes: { doNotContact: false, smsDeclined: false },
    callVetoError: false,
    handoffReservationId: null,
    whereNotCalls: [],
    capError: false,
    ringRow: null,
    unstartedRow: null,
    competingCall: null,
    customerRow: { phone: '+19415550101' },
    leadText: { id: 'sms-lead-1' },
    claimed: 1,
    updates: [],
    inserts: [],
    lockCalls: [],
    staffCallRingRow: null,
  });
}

function mockMakeQuery(table) {
  let isCount = false;
  const filters = [];
  const q = {
    where(...args) {
      if (typeof args[0] === 'function') { args[0].call(q); return q; }
      filters.push(args);
      return q;
    },
    orWhere(fn) { if (typeof fn === 'function') fn.call(q); return q; },
    whereIn(...args) { filters.push(args); return q; },
    whereNot(...args) { mockState.whereNotCalls.push({ table, args }); filters.push(['whereNot', ...args]); return q; },
    whereNotIn(...args) { filters.push(args); return q; },
    whereNull(...args) { filters.push(args); return q; },
    whereNotNull(...args) { filters.push(args); return q; },
    whereRaw(...args) { filters.push(args); return q; },
    orWhereRaw(...args) { filters.push(args); return q; },
    modify(fn) { fn(q); return q; },
    forNoKeyUpdate() { return q; },
    orderBy() { return q; },
    count() { isCount = true; return q; },
    select() {
      if (table === 'sms_log') return Promise.resolve(mockState.inboundSmsRows);
      return Promise.resolve([]);
    },
    update(payload) { mockState.updates.push({ table, payload, filters }); return Promise.resolve(mockState.claimed); },
    first() {
      if (table === 'sms_log') {
        const hasType = (t) => filters.some(([a]) => a && typeof a === 'object' && a.message_type === t);
        if (isCount) {
          if (mockState.capError) return Promise.reject(new Error('db_down'));
          return Promise.resolve({ count: String(mockState.autoCount24h) });
        }
        if (hasType('lead_call_missed_fallback')) return Promise.resolve(mockState.priorFallback24h);
        const hasStatusIn = filters.some(([col, vals]) => col === 'status' && Array.isArray(vals) && vals.includes('sending'));
        if (hasStatusIn) return Promise.resolve(mockState.humanReplyInFlight);
        const hasReplyCall = filters.some(([sql]) => typeof sql === 'string' && sql.includes('Reply CALL'));
        if (hasReplyCall) return Promise.resolve(mockState.leadText);
        return Promise.resolve(mockState.recentConversation);
      }
      if (table === 'customers') return Promise.resolve(mockState.customerRow);
      if (table === 'lead_callback_requests') return Promise.resolve(mockState.textCallbackReq);
      if (table === 'call_log') {
        const bySid = filters.some(([a]) => a && typeof a === 'object' && a.twilio_call_sid);
        if (bySid) return Promise.resolve(mockState.ringRow);
        const byId = filters.some(([a]) => a && typeof a === 'object' && a.id);
        if (byId) return Promise.resolve(mockState.unstartedRow);
        return Promise.resolve(mockState.competingCall);
      }
      if (table === 'leads') return Promise.resolve({ id: 'lead-1' });
      if (table === 'system_settings') return Promise.resolve(mockState.staffCallRingRow);
      return Promise.resolve(null);
    },
  };
  return q;
}

const mockDb = jest.fn((table) => mockMakeQuery(table));
mockDb.raw = jest.fn((sql, bindings) => ({ __raw: sql, bindings }));
mockDb.transaction = async (fn) => {
  const trx = (table) => mockMakeQuery(table);
  trx.raw = jest.fn((sql, bindings) => ({ __raw: sql, bindings }));
  trx.isTransaction = true;
  trx.transaction = async (inner) => inner(trx);
  return fn(trx);
};

const mockSendCustomerMessage = jest.fn(async (input) => {
  if (typeof input.withSmsHandoff === 'function') {
    const verdict = await input.withSmsHandoff(async () => ({ ok: true }), {
      reservationId: mockState.handoffReservationId,
    });
    if (verdict && verdict.ok === false) {
      return { sent: false, blocked: true, deliveryOutcome: 'not_sent', code: verdict.code };
    }
  }
  return { sent: true, providerMessageId: 'SM00000000000000000000000000000001' };
});
const mockBridge = jest.fn(async () => ({ callSid: 'CA00000000000000000000000000000002', callLogId: 'call-leg-2' }));
const mockInsertBridgeRow = jest.fn(async () => 'call-leg-1');
const mockNotifyAdmin = jest.fn(async () => ({ id: 'notif-1', deduped: false }));

jest.mock('../models/db', () => mockDb);
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../utils/customer-comms-lock', () => ({
  withSmsConsentLock: async (_db, key, fn) => {
    mockState.lockCalls.push(key);
    const trx = (table) => mockMakeQuery(table);
    trx.raw = jest.fn((sql, bindings) => ({ __raw: sql, bindings }));
    return fn(trx);
  },
}));
jest.mock('../services/messaging/send-customer-message', () => ({
  sendCustomerMessage: (...args) => mockSendCustomerMessage(...args),
  normalizeRecipient: (p) => p,
  classifyDeliveryCertainty: (r) => (r?.deliveryOutcome === 'not_sent' ? 'not_sent' : 'unknown'),
}));
jest.mock('../services/call-bridge', () => ({
  placeBridgeCall: (...args) => mockBridge(...args),
  insertBridgeRow: (...args) => mockInsertBridgeRow(...args),
}));
jest.mock('../services/home-line', () => ({ homeLineCallerId: () => '+19415550111' }));
jest.mock('../config/twilio-numbers', () => ({
  getOutboundNumber: () => '+19415550100',
  isInternalNumber: () => false,
  internalAlertCallerId: () => '+19415550122',
}));
jest.mock('../services/notification-service', () => ({ notifyAdmin: (...args) => mockNotifyAdmin(...args) }));
jest.mock('../services/messaging/auto-text-holds', () => ({
  callVetoesForNumber: jest.fn(async () => {
    if (mockState.callVetoError) throw new Error('veto_db_down');
    return mockState.callVetoes;
  }),
}));

const { countSegments } = require('../services/messaging/segment-counter');
const { ringForCallReply, placeRing, noteRingEnded, inVirginiaHours, resolveVirginiaPhone, _test } = require('../services/lead-call-reply-ring');

const PHONE = '+19415550101';
const LEAD_CUSTOMER = { id: 'cust-1', first_name: 'Sam', last_name: 'Sample', pipeline_stage: 'new_lead' };
const WEEKDAY_10AM_ET = new Date('2026-12-15T15:00:00Z');
const WEEKDAY_6PM_ET = new Date('2026-12-15T23:00:00Z');
const SATURDAY_10AM_ET = new Date('2026-12-19T15:00:00Z');
const NIGHT_9PM_ET = new Date('2026-12-16T02:00:00Z');

const staffCallRing = require('../services/staff-call-ring');

beforeEach(() => {
  jest.clearAllMocks();
  resetState();
  staffCallRing._test.resetCache();
  delete process.env.GATE_LEAD_CALL_FALLBACK;
  delete process.env.WAVES_FALLBACK_FORWARD_NUMBERS;
  delete process.env.WAVES_CSR_NUMBER_MAP;
  delete process.env.VIRGINIA_PHONE;
  delete process.env.ADAM_PHONE;
});

describe('PR B2: Virginia-first CALL routing and missed-CALL fallback SMS (GATE_LEAD_CALL_FALLBACK)', () => {
  test('resolves Virginia phone from WAVES_CSR_NUMBER_MAP or VIRGINIA_PHONE and honors Mon-Fri 8-5 ET', () => {
    expect(resolveVirginiaPhone({ WAVES_CSR_NUMBER_MAP: '+19415550150:Adam,+17205550199:Virginia', ADAM_PHONE: '+19415550150' }))
      .toBe('+17205550199');
    expect(resolveVirginiaPhone({ VIRGINIA_PHONE: '+17205550199', ADAM_PHONE: '+17205550199' })).toBeNull();
    expect(inVirginiaHours(WEEKDAY_10AM_ET)).toBe(true);
    expect(inVirginiaHours(WEEKDAY_6PM_ET)).toBe(false);
    expect(inVirginiaHours(SATURDAY_10AM_ET)).toBe(false);
  });

  test('gate OFF: rings Adam directly even during weekday 8-5 ET and sends zero fallback SMS on miss', async () => {
    process.env.WAVES_CSR_NUMBER_MAP = '+19415550150:Adam,+17205550199:Virginia';
    process.env.ADAM_PHONE = '+19415550150';

    const out = await ringForCallReply({ customer: LEAD_CUSTOMER, body: 'CALL', fromPhone: PHONE, now: WEEKDAY_10AM_ET });
    expect(out.rang).toBe(true);
    expect(mockBridge.mock.calls[0][0].bridgePhone).toBe('+19415550150');
    expect(mockBridge.mock.calls[0][0].ringTimeoutSeconds).toBe(20);

    mockState.ringRow = {
      id: 'call-leg-1', customer_id: 'cust-1', to_phone: PHONE, from_phone: '+19415550111',
      bridged_at: null, metadata: { leadName: 'Sam Sample', leadFirstName: 'Sam', leadPhone: PHONE, leadId: 'lead-1', fallbackEligible: true },
    };
    await noteRingEnded({ callSid: 'CA00000000000000000000000000000002', callStatus: 'no-answer' });
    expect(mockNotifyAdmin).toHaveBeenCalledTimes(1);
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();

    const directOff = await _test.sendMissedCallFallbackSms(mockState.ringRow, mockState.ringRow.metadata, 'call-leg-1', WEEKDAY_10AM_ET);
    expect(directOff).toEqual({ sent: false, skipped: 'gate_off' });
  });

  test('booked callbacks via placeRing (without allowVirginiaFallback) stay Adam-only with zero fallback SMS even when gate is ON', async () => {
    process.env.GATE_LEAD_CALL_FALLBACK = 'true';
    process.env.WAVES_CSR_NUMBER_MAP = '+19415550150:Adam,+17205550199:Virginia';
    process.env.ADAM_PHONE = '+19415550150';

    const out = await placeRing({ customer: LEAD_CUSTOMER, fromPhone: PHONE, now: WEEKDAY_10AM_ET, blocker: async () => null });
    expect(out.rang).toBe(true);
    expect(mockBridge.mock.calls[0][0].bridgePhone).toBe('+19415550150');
    expect(mockBridge.mock.calls[0][0].metadata.fallbackEligible).toBeUndefined();

    const skipBooked = await _test.sendMissedCallFallbackSms(
      { id: 'call-booked', customer_id: 'cust-1', to_phone: PHONE, bridged_at: null },
      { leadFirstName: 'Sam', leadId: 'lead-1' },
      'call-booked',
      WEEKDAY_10AM_ET,
    );
    expect(skipBooked).toEqual({ sent: false, skipped: 'not_immediate_call_reply' });
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
  });

  test('gate ON during weekday 8-5 ET: rings Virginia first, cascades transactionally to Adam, then sends 1-segment fallback SMS via withSmsConsentLock if Adam also misses', async () => {
    process.env.GATE_LEAD_CALL_FALLBACK = 'true';
    process.env.WAVES_CSR_NUMBER_MAP = '+19415550150:Adam,+17205550199:Virginia';
    process.env.ADAM_PHONE = '+19415550150';

    const ring1 = await ringForCallReply({ customer: LEAD_CUSTOMER, body: 'CALL', fromPhone: PHONE, now: WEEKDAY_10AM_ET });
    expect(ring1.rang).toBe(true);
    expect(mockBridge).toHaveBeenCalledTimes(1);
    expect(mockBridge.mock.calls[0][0].bridgePhone).toBe('+17205550199');
    expect(mockBridge.mock.calls[0][0].ringTimeoutSeconds).toBe(18);
    expect(mockBridge.mock.calls[0][0].metadata.fallbackEligible).toBe(true);

    jest.useFakeTimers();
    jest.setSystemTime(WEEKDAY_10AM_ET);
    try {
      mockState.ringRow = {
        id: 'call-leg-1',
        customer_id: 'cust-1',
        to_phone: PHONE,
        from_phone: '+19415550111',
        bridged_at: null,
        metadata: {
          fallbackEligible: true,
          leadName: 'Sam Sample',
          leadFirstName: 'Sam',
          leadPhone: PHONE,
          leadId: 'lead-1',
          ringStage: 'virginia',
          fallbackPhone: '+19415550150',
          ringStartedAt: WEEKDAY_10AM_ET.toISOString(),
          customerStage: 'new_lead',
        },
      };
      await noteRingEnded({ callSid: 'CA-leg-1', callStatus: 'no-answer' });
      expect(mockBridge).toHaveBeenCalledTimes(2);
      expect(mockBridge.mock.calls[1][0].bridgePhone).toBe('+19415550150');
      // Child insert happened inside the same transaction as the cascade claim (2nd arg is trx fn).
      expect(typeof mockInsertBridgeRow.mock.calls[1][1]).toBe('function');
      expect(mockNotifyAdmin).not.toHaveBeenCalled();
      expect(mockSendCustomerMessage).not.toHaveBeenCalled();

      // Already-delegated Virginia row revisited later (after 8 PM or gate off) NEVER raises a false missed bell.
      delete process.env.GATE_LEAD_CALL_FALLBACK;
      const delegatedAgain = await _test.handleMissedStage({
        ...mockState.ringRow,
        metadata: { ...mockState.ringRow.metadata, virginia_fallback_at: WEEKDAY_10AM_ET.toISOString() },
      }, NIGHT_9PM_ET);
      expect(delegatedAgain).toBe(false);
      expect(mockNotifyAdmin).not.toHaveBeenCalled();

      process.env.GATE_LEAD_CALL_FALLBACK = 'true';
      mockState.ringRow = {
        id: 'call-leg-2',
        customer_id: 'cust-1',
        to_phone: PHONE,
        from_phone: '+19415550111',
        bridged_at: null,
        metadata: {
          fallbackEligible: true,
          leadName: 'Sam Sample',
          leadFirstName: 'Sam',
          leadPhone: PHONE,
          leadId: 'lead-1',
          ringStage: 'adam_fallback',
          parentRingCallLogId: 'call-leg-1',
          ringStartedAt: WEEKDAY_10AM_ET.toISOString(),
          customerStage: 'new_lead',
        },
      };
      await noteRingEnded({ callSid: 'CA-leg-2', callStatus: 'no-answer' });
      expect(mockNotifyAdmin).toHaveBeenCalledTimes(1);
      expect(mockNotifyAdmin.mock.calls[0][3].dedupeKey).toBe('lead-call-reply-missed:call-leg-1');
      expect(mockSendCustomerMessage).toHaveBeenCalledTimes(1);
      const sent = mockSendCustomerMessage.mock.calls[0][0];
      expect(sent.entryPoint).toBe('lead_call_missed_fallback');
      expect(typeof sent.withSmsHandoff).toBe('function');
      expect(mockState.lockCalls).toEqual([{ phone: PHONE, customerId: 'cust-1' }]);
      expect(sent.body).toBe("Hi Sam, Waves here. We missed your call request right now. Reply TEXT to handle it here, or we'll call you back soon. Reply STOP to opt out.");
      expect(sent.body.length).toBeLessThanOrEqual(155);
      expect(countSegments(sent.body)).toMatchObject({ encoding: 'GSM_7', segmentCount: 1 });
      expect(sent.body).not.toMatch(/[\u2013\u2014]/);
    } finally {
      jest.useRealTimers();
    }
  });

  test('fallback SMS enforces <=3 automated outbound texts/24h cap, 8 AM-8 PM ET window, and existing-customer STOP policy', async () => {
    process.env.GATE_LEAD_CALL_FALLBACK = 'true';
    const row = { id: 'call-leg-2', customer_id: 'cust-1', to_phone: PHONE, bridged_at: null };
    const meta = { fallbackEligible: true, leadFirstName: 'Sam', leadId: 'lead-1', customerStage: 'new_lead' };

    mockState.autoCount24h = 3;
    expect(await _test.sendMissedCallFallbackSms(row, meta, 'call-leg-1', WEEKDAY_10AM_ET))
      .toEqual({ sent: false, skipped: 'auto_sms_cap_24h' });
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();

    mockState.autoCount24h = 0;
    expect(await _test.sendMissedCallFallbackSms(row, meta, 'call-leg-1', NIGHT_9PM_ET))
      .toEqual({ sent: false, skipped: 'after_hours' });
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();

    const custBody = _test.buildMissedFallbackBody('Sam', 'active_customer');
    expect(custBody).not.toContain('Reply STOP');
    expect(countSegments(custBody)).toMatchObject({ encoding: 'GSM_7', segmentCount: 1 });
  });

  test('blocks fallback on verbal call opt-out (and fails closed), in-flight staff reply, own-reservation exclusion, post-8pm dispatch clock, and subsequent TEXT before Adam cascade', async () => {
    process.env.GATE_LEAD_CALL_FALLBACK = 'true';
    const row = { id: 'call-leg-2', customer_id: 'cust-1', to_phone: PHONE, bridged_at: null };
    const meta = {
      fallbackEligible: true,
      leadFirstName: 'Sam',
      leadId: 'lead-1',
      customerStage: 'new_lead',
      ringStartedAt: WEEKDAY_10AM_ET.toISOString(),
    };

    // Verbal opt-out on call blocks inside withSmsHandoff.
    mockState.callVetoes = { doNotContact: false, smsDeclined: true };
    expect(await _test.sendMissedCallFallbackSms(row, meta, 'call-leg-1', WEEKDAY_10AM_ET))
      .toEqual({ sent: false, skipped: 'CALL_SMS_DECLINED' });

    // Call veto lookup failure fails closed.
    mockState.callVetoes = { doNotContact: false, smsDeclined: false };
    mockState.callVetoError = true;
    expect(await _test.sendMissedCallFallbackSms(row, meta, 'call-leg-1', WEEKDAY_10AM_ET))
      .toEqual({ sent: false, skipped: 'CALL_VETO_CHECK_FAILED' });
    mockState.callVetoError = false;

    // In-flight manual staff reply (sending/scheduled placeholder) blocks fallback.
    mockState.humanReplyInFlight = { id: 'sms-human-1' };
    expect(await _test.sendMissedCallFallbackSms(row, meta, 'call-leg-1', WEEKDAY_10AM_ET))
      .toEqual({ sent: false, skipped: 'conversation_active' });
    mockState.humanReplyInFlight = null;

    // Own provider_handoff reservation ID is excluded from cap count via whereNot('id', reservationId).
    mockState.handoffReservationId = 'sms-res-self-1';
    expect(await _test.sendMissedCallFallbackSms(row, meta, 'call-leg-1', WEEKDAY_10AM_ET))
      .toEqual({ sent: true });
    expect(mockState.whereNotCalls.some((c) => c.table === 'sms_log' && c.args[0] === 'id' && c.args[1] === 'sms-res-self-1')).toBe(true);
    mockState.handoffReservationId = null;

    // Subsequent TEXT preference while Virginia rings cancels Adam cascade and stamps text_superseded_at.
    mockState.textCallbackReq = { id: 'req-text-1' };
    const virginiaRow = {
      id: 'call-leg-1',
      customer_id: 'cust-1',
      to_phone: PHONE,
      from_phone: '+19415550111',
      bridged_at: null,
      metadata: {
        fallbackEligible: true,
        ringStage: 'virginia',
        fallbackPhone: '+19415550150',
        ringStartedAt: WEEKDAY_10AM_ET.toISOString(),
        leadFirstName: 'Sam',
        leadId: 'lead-1',
      },
    };
    expect(await _test.handleMissedStage(virginiaRow, WEEKDAY_10AM_ET)).toBe(false);
    expect(mockBridge).not.toHaveBeenCalled();
    expect(mockState.updates.some((u) => u.table === 'call_log' && String(u.payload.metadata?.__raw || '').includes('jsonb_build_object') && u.payload.metadata.bindings?.[0] === 'text_superseded_at')).toBe(true);
    mockState.textCallbackReq = null;

    // Competing outbound call during Virginia ring cancels Adam cascade under phone lock.
    mockState.updates.length = 0;
    mockState.competingCall = { id: 'call-staff-manual-1' };
    expect(await _test.handleMissedStage(virginiaRow, WEEKDAY_10AM_ET)).toBe(false);
    expect(mockBridge).not.toHaveBeenCalled();
    expect(mockState.updates.some((u) => u.table === 'call_log' && u.payload.metadata?.bindings?.[0] === 'competing_call_superseded_at')).toBe(true);
    mockState.competingCall = null;

    // Subsequent TEXT preference during Adam ring suppresses missed-call alert AND fallback SMS.
    mockState.textCallbackReq = { id: 'req-text-adam' };
    mockNotifyAdmin.mockClear();
    mockSendCustomerMessage.mockClear();
    const adamRow = {
      id: 'call-leg-2',
      customer_id: 'cust-1',
      to_phone: PHONE,
      from_phone: '+19415550111',
      bridged_at: null,
      metadata: {
        fallbackEligible: true,
        ringStage: 'adam_fallback',
        parentRingCallLogId: 'call-leg-1',
        ringStartedAt: WEEKDAY_10AM_ET.toISOString(),
        leadFirstName: 'Sam',
        leadId: 'lead-1',
      },
    };
    expect(await _test.handleMissedStage(adamRow, WEEKDAY_10AM_ET)).toBe(false);
    expect(mockNotifyAdmin).not.toHaveBeenCalled();
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
    mockState.textCallbackReq = null;

    // Deleted or phone-changed customer blocks fallback SMS inside withSmsConsentLock.
    mockState.customerRow = { phone: '+19415559999' };
    expect(await _test.sendMissedCallFallbackSms(row, meta, 'call-leg-1', WEEKDAY_10AM_ET))
      .toEqual({ sent: false, skipped: 'LEAD_SUBJECT_CHANGED' });
    mockState.customerRow = { phone: PHONE };

    // Late Twilio SID adoption between read and conditional update aborts unstarted-ring recovery.
    mockState.unstartedRow = virginiaRow;
    mockState.claimed = 0;
    mockBridge.mockClear();
    expect(await _test.settleUnstartedRing('call-leg-1')).toBe(false);
    expect(mockBridge).not.toHaveBeenCalled();
    mockState.unstartedRow = null;
    mockState.claimed = 1;

    // Live wall clock past 8 PM ET inside withSmsHandoff blocks even if precheck passed at 7:59:55 PM ET.
    jest.useFakeTimers();
    try {
      jest.setSystemTime(new Date('2026-12-16T00:59:55Z')); // 7:59:55 PM ET
      mockSendCustomerMessage.mockImplementationOnce(async (input) => {
        jest.setSystemTime(new Date('2026-12-16T01:00:05Z')); // 8:00:05 PM ET during lock wait
        const verdict = await input.withSmsHandoff(async () => ({ ok: true }), {});
        return verdict.ok
          ? { sent: true, providerMessageId: 'SM00000000000000000000000000000002' }
          : { sent: false, blocked: true, deliveryOutcome: 'not_sent', code: verdict.code };
      });
      expect(await _test.sendMissedCallFallbackSms(row, meta, 'call-leg-1'))
        .toEqual({ sent: false, skipped: 'AFTER_HOURS' });
    } finally {
      jest.useRealTimers();
    }
  });

  test('production send-customer-message allows withSmsHandoff for lead + missed_call_followup + lead_call_missed_fallback', () => {
    const fs = require('fs');
    const path = require('path');
    const src = fs.readFileSync(path.join(__dirname, '../services/messaging/send-customer-message.js'), 'utf8');
    expect(src).toMatch(/input\.purpose === 'missed_call_followup' && input\.entryPoint === 'lead_call_missed_fallback'/);
  });

  test('gate ON during weekday 8-5 ET skips Virginia straight to Adam when Virginia is paused in staff_call_ring', async () => {
    process.env.GATE_LEAD_CALL_FALLBACK = 'true';
    process.env.WAVES_FALLBACK_FORWARD_NUMBERS = '+19415550150,+17205550199';
    process.env.WAVES_CSR_NUMBER_MAP = '+19415550150:Adam,+17205550199:Virginia';
    process.env.ADAM_PHONE = '+19415550150';
    mockState.staffCallRingRow = { value: JSON.stringify({ pausedNumbers: ['+17205550199'] }) };

    const out = await ringForCallReply({ customer: LEAD_CUSTOMER, body: 'CALL', fromPhone: PHONE, now: WEEKDAY_10AM_ET });
    expect(out.rang).toBe(true);
    expect(mockBridge).toHaveBeenCalledTimes(1);
    expect(mockBridge.mock.calls[0][0].bridgePhone).toBe('+19415550150');
    expect(mockBridge.mock.calls[0][0].ringTimeoutSeconds).toBe(20);
    expect(mockBridge.mock.calls[0][0].metadata.ringStage).toBe('adam');
    expect(mockBridge.mock.calls[0][0].metadata.fallbackPhone).toBeNull();
    expect(mockBridge.mock.calls[0][0].metadata.fallbackEligible).toBe(true);
  });

  test('paused Adam respects Virginia hours/gate/booked callbacks (bell-only without SMS, defers booked callbacks without consuming blocker), honors mid-ring pauses & competing calls, and shares all-paused recovery', async () => {
    process.env.GATE_LEAD_CALL_FALLBACK = 'true';
    process.env.WAVES_FALLBACK_FORWARD_NUMBERS = '+19415550150,+17205550199';
    process.env.WAVES_CSR_NUMBER_MAP = '+19415550150:Adam,+17205550199:Virginia';
    process.env.ADAM_PHONE = '+19415550150';

    // 1. Start Virginia's weekday ring while nobody is paused.
    mockState.staffCallRingRow = null;
    const initial = await ringForCallReply({ customer: LEAD_CUSTOMER, body: 'CALL', fromPhone: PHONE, now: WEEKDAY_10AM_ET });
    expect(initial.rang).toBe(true);
    expect(mockBridge).toHaveBeenCalledTimes(1);
    expect(mockBridge.mock.calls[0][0].bridgePhone).toBe('+17205550199');
    expect(mockBridge.mock.calls[0][0].metadata.fallbackPhone).toBe('+19415550150');

    // 2. Another process pauses Adam in DB mid-ring: handleMissedStage reads DB fresh, skips Adam, and settles to bell + fallback SMS (since Virginia DID ring).
    mockState.staffCallRingRow = { value: JSON.stringify({ pausedNumbers: ['+19415550150'] }) };
    mockBridge.mockClear();
    mockNotifyAdmin.mockClear();
    mockSendCustomerMessage.mockClear();
    const midRingRow = {
      id: 'call-leg-adam-paused',
      customer_id: 'cust-1',
      to_phone: PHONE,
      from_phone: '+19415550111',
      bridged_at: null,
      metadata: {
        fallbackEligible: true,
        ringStage: 'virginia',
        fallbackPhone: '+19415550150',
        ringStartedAt: WEEKDAY_10AM_ET.toISOString(),
        leadFirstName: 'Sam',
        leadId: 'lead-1',
      },
    };
    expect(await _test.handleMissedStage(midRingRow, WEEKDAY_10AM_ET)).toBe(true);
    expect(mockBridge).not.toHaveBeenCalled();
    expect(mockNotifyAdmin).toHaveBeenCalledTimes(1);
    expect(mockSendCustomerMessage).toHaveBeenCalledTimes(1);

    // 3. Skipping Adam's cascade STILL enforces competing-call suppression under the phone lock.
    mockBridge.mockClear();
    mockNotifyAdmin.mockClear();
    mockSendCustomerMessage.mockClear();
    mockState.updates.length = 0;
    mockState.competingCall = { id: 'call-staff-manual-2' };
    expect(await _test.handleMissedStage(midRingRow, WEEKDAY_10AM_ET)).toBe(false);
    expect(mockBridge).not.toHaveBeenCalled();
    expect(mockNotifyAdmin).not.toHaveBeenCalled();
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
    expect(mockState.updates.some((u) => u.table === 'call_log' && u.payload.metadata?.bindings?.[0] === 'competing_call_superseded_at')).toBe(true);
    mockState.competingCall = null;

    // 4. After Virginia's hours (6 PM ET) with Adam paused: NEVER bypasses to Virginia, NEVER dials paused Adam, inserts NO call_log row (preserving 24h ring allowance), and stays BELL-ONLY (zero customer SMS).
    mockBridge.mockClear();
    mockInsertBridgeRow.mockClear();
    mockNotifyAdmin.mockClear();
    mockSendCustomerMessage.mockClear();
    const afterHoursOut = await ringForCallReply({ customer: LEAD_CUSTOMER, body: 'CALL', fromPhone: PHONE, now: WEEKDAY_6PM_ET });
    expect(afterHoursOut).toEqual({ rang: false, reason: 'staff_paused' });
    expect(mockInsertBridgeRow).not.toHaveBeenCalled();
    expect(mockBridge).not.toHaveBeenCalled();
    expect(mockNotifyAdmin).toHaveBeenCalledTimes(1);
    expect(mockNotifyAdmin.mock.calls[0][3].dedupeKey).toBe('lead-call-reply-missed:paused:9415550101:2026-12-15');
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();

    // 5. Booked callback (allowVirginiaFallback: false) with Adam paused: returns staff_paused BEFORE running blocker so booking is NOT consumed, zero dial, zero SMS.
    mockBridge.mockClear();
    mockInsertBridgeRow.mockClear();
    mockNotifyAdmin.mockClear();
    mockSendCustomerMessage.mockClear();
    const bookedBlocker = jest.fn(async () => null);
    const bookedOut = await placeRing({ customer: LEAD_CUSTOMER, fromPhone: PHONE, now: WEEKDAY_10AM_ET, blocker: bookedBlocker });
    expect(bookedOut).toEqual({ rang: false, reason: 'staff_paused' });
    expect(bookedBlocker).not.toHaveBeenCalled();
    expect(mockInsertBridgeRow).not.toHaveBeenCalled();
    expect(mockBridge).not.toHaveBeenCalled();
    expect(mockNotifyAdmin).not.toHaveBeenCalled();
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();

    // 6. Gate OFF with Adam paused during weekday hours: NEVER bypasses to Virginia or dials paused Adam, bell-only with no call_log insert (zero SMS).
    delete process.env.GATE_LEAD_CALL_FALLBACK;
    mockBridge.mockClear();
    mockInsertBridgeRow.mockClear();
    mockNotifyAdmin.mockClear();
    mockSendCustomerMessage.mockClear();
    const gateOffOut = await ringForCallReply({ customer: LEAD_CUSTOMER, body: 'CALL', fromPhone: PHONE, now: WEEKDAY_10AM_ET });
    expect(gateOffOut).toEqual({ rang: false, reason: 'staff_paused' });
    expect(mockInsertBridgeRow).not.toHaveBeenCalled();
    expect(mockBridge).not.toHaveBeenCalled();
    expect(mockNotifyAdmin).toHaveBeenCalledTimes(1);
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();

    // 7. All-paused stale DB row fails open just like voice routing (both phones recovered, weekday CALL rings Virginia with Adam fallback).
    process.env.GATE_LEAD_CALL_FALLBACK = 'true';
    mockState.staffCallRingRow = { value: JSON.stringify({ pausedNumbers: ['+19415550150', '+17205550199'] }) };
    mockBridge.mockClear();
    const recoveredOut = await ringForCallReply({ customer: LEAD_CUSTOMER, body: 'CALL', fromPhone: PHONE, now: WEEKDAY_10AM_ET });
    expect(recoveredOut.rang).toBe(true);
    expect(mockBridge).toHaveBeenCalledTimes(1);
    expect(mockBridge.mock.calls[0][0].bridgePhone).toBe('+17205550199');
    expect(mockBridge.mock.calls[0][0].metadata.fallbackPhone).toBe('+19415550150');
  });
});
