'use strict';

/**
 * Post-call wrap-up SMS (GATE_VOICE_POST_CALL_SMS_WRAPUP — dark by default).
 * Proves:
 *  - Gate OFF -> zero DB reads, zero sends (both stage and /relay-complete confirm)
 *  - Ineligible sessions return immediately with zero DB writes and zero sends
 *  - All 4 completed outcomes render deterministic GSM-7 <=1-segment Waves copy
 *  - English + Spanish + curly-apostrophe verbal opt-outs ("Please don’t send me any texts"),
 *    prior-leg { text } objects, reused-lead DNC/email-only, and all 4 SMS hold switches
 *    (including "My dog ate the bait" and "You charged me twice") block cleanly
 *  - Account-phone / secondary-contact DB guard blocks when customerId is null
 *  - Cached landline / fixedVoip skips AND real checkLineType honors skipPaidLineTypeLookup:true
 *  - Generation-bound two-event completion barrier works in BOTH orders, sends at most once,
 *    and NEVER dispatches a stale earlier leg's staged payload on a reconnected generation
 *  - DB error logs carry sanitized error codes only — never raw phone numbers from err.message
 */

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/messaging/send-customer-message', () => ({
  sendCustomerMessage: jest.fn(),
}));
jest.mock('../services/messaging/validators/line-type', () => ({
  readCachedLineType: jest.fn(async () => ({ state: 'miss' })),
  NON_SMS_LINE_TYPES: new Set(['landline', 'fixedVoip']),
}));
jest.mock('../services/messaging/auto-text-holds', () => ({
  callVetoesForNumber: jest.fn(async () => ({ doNotContact: false, smsDeclined: false })),
}));

const logger = require('../services/logger');
const { sendCustomerMessage } = require('../services/messaging/send-customer-message');
const { readCachedLineType } = require('../services/messaging/validators/line-type');
const { callVetoesForNumber } = require('../services/messaging/auto-text-holds');
const { countSegments, detectEncoding } = require('../services/messaging/segment-counter');
const { lintComms } = require('../services/comms-lint');
const postCallSms = require('../services/voice-agent/relay-post-call-sms');

const CALL_SID = 'CA-wrapup-1';
const FROM = '+19415550142';
const TO = '+19412691697';

function makeStatefulDb({
  leadById = null,
  leadByCallSid = null,
  customerPhoneMatch = null,
  customerPhoneError = null,
  callOutcome = 'ai_handled',
  fromPhone = FROM,
  toPhone = TO,
  initialMeta = {},
} = {}) {
  const row = {
    id: 'cl-1',
    twilio_call_sid: CALL_SID,
    call_outcome: callOutcome,
    from_phone: fromPhone,
    to_phone: toPhone,
    metadata: { ...initialMeta },
  };
  const updates = [];
  const state = { leadById, leadByCallSid };

  const makeLeadsChain = () => {
    const conds = {};
    const chain = {
      where: jest.fn((arg) => { Object.assign(conds, arg || {}); return chain; }),
      whereNull: jest.fn(() => chain),
      first: jest.fn(async () => (conds.id ? state.leadById : state.leadByCallSid)),
    };
    return chain;
  };

  const makeCustomersChain = () => {
    const chain = {
      whereNull: jest.fn(() => chain),
      where: jest.fn((arg) => { if (typeof arg === 'function') arg(chain); return chain; }),
      whereRaw: jest.fn(() => chain),
      orWhereRaw: jest.fn(() => chain),
      first: jest.fn(async () => {
        if (customerPhoneError) throw customerPhoneError;
        return customerPhoneMatch;
      }),
    };
    return chain;
  };

  const makeCallLogChain = () => {
    const rawClauses = [];
    let requireAiHandled = false;
    const chain = {
      where: jest.fn((col, val) => {
        if (col === 'call_outcome' && val === 'ai_handled') requireAiHandled = true;
        return chain;
      }),
      whereRaw: jest.fn((sql) => { rawClauses.push(String(sql)); return chain; }),
      whereNull: jest.fn(() => chain),
      orWhereRaw: jest.fn(() => chain),
      first: jest.fn(async () => ({
        id: row.id,
        from_phone: row.from_phone,
        to_phone: row.to_phone,
      })),
      update: jest.fn(async (payload, returning) => {
        updates.push({ payload, returning, rawClauses: [...rawClauses] });
        if (requireAiHandled && row.call_outcome !== 'ai_handled') return returning ? [] : 0;
        const sqlText = rawClauses.join(' ; ');
        if (sqlText.includes(`${postCallSms.CLAIM_STAMP_KEY}' IS NULL`) && row.metadata[postCallSms.CLAIM_STAMP_KEY]) {
          return returning ? [] : 0;
        }
        if (sqlText.includes(`${postCallSms.CONFIRMED_KEY}' IS NOT NULL`) && !row.metadata[postCallSms.CONFIRMED_KEY]) {
          return returning ? [] : 0;
        }
        if (sqlText.includes(`${postCallSms.READY_KEY}' IS NOT NULL`) && !row.metadata[postCallSms.READY_KEY]) {
          return returning ? [] : 0;
        }
        if (sqlText.includes("->>'generation')")) {
          const rGen = row.metadata[postCallSms.READY_KEY]?.generation;
          const cGen = row.metadata[postCallSms.CONFIRMED_KEY]?.generation;
          const curGen = row.metadata.relay_reconnect_ms || 0;
          if (rGen == null || cGen == null || String(rGen) !== String(cGen) || String(rGen) !== String(curGen)) return returning ? [] : 0;
        }
        if (sqlText.includes("relay_session_claim_owner") && row.metadata.relay_session_claim_owner) {
          if (String(row.metadata[postCallSms.READY_KEY]?.owner || '') !== String(row.metadata.relay_session_claim_owner)) {
            return returning ? [] : 0;
          }
        }
        if (sqlText.includes("relay_transfer_ring_at' IS NULL") && row.metadata.relay_transfer_ring_at) {
          return returning ? [] : 0;
        }
        const rawSql = String(payload?.metadata?.__raw || '');
        const binding = payload?.metadata?.bindings?.[0];
        if (rawSql.includes(postCallSms.READY_KEY)) row.metadata[postCallSms.READY_KEY] = JSON.parse(binding);
        if (rawSql.includes(postCallSms.CONFIRMED_KEY)) row.metadata[postCallSms.CONFIRMED_KEY] = JSON.parse(binding);
        if (rawSql.includes(postCallSms.CLAIM_STAMP_KEY)) row.metadata[postCallSms.CLAIM_STAMP_KEY] = binding;
        if (rawSql.includes(postCallSms.OUTCOME_KEY)) row.metadata.post_call_sms_wrapup_outcome = binding;
        return returning ? [{
          id: row.id,
          from_phone: row.from_phone,
          to_phone: row.to_phone,
          metadata: { ...row.metadata },
        }] : 1;
      }),
    };
    return chain;
  };

  const db = jest.fn((table) => {
    if (table === 'leads') return makeLeadsChain();
    if (table === 'customers') return makeCustomersChain();
    return makeCallLogChain();
  });
  db.raw = jest.fn((sql, bindings) => ({ __raw: sql, bindings }));
  db._row = row;
  db._state = state;
  db._updates = updates;
  return db;
}

function baseFacts(over = {}) {
  return {
    db: makeStatefulDb(),
    callSid: CALL_SID,
    from: FROM,
    to: TO,
    sandbox: false,
    practiceLine: false,
    callerVerified: true,
    accountLookupCompleted: true,
    sessionGeneration: 0,
    customerId: null,
    isSecondaryContact: false,
    contactRestricted: false,
    callerTurnCount: 3,
    callerTurns: ['Hi, I have ghost ants in the kitchen.', 'Yes, Tuesday morning works.'],
    callSummary: 'Caller asked to book pest control for ghost ants in Bradenton.',
    bookingRequested: true,
    reserviceFiled: false,
    estimateQueued: false,
    transferRequested: false,
    pendingWrites: false,
    leadCaptured: true,
    leadId: 'lead-1',
    fence: (q) => q,
    ...over,
  };
}

const CONFIRMED_GEN0 = { at: '2026-11-28T20:00:00Z', generation: 0 };

const SAVED_ENV = {};
const ENV_KEYS = [
  'GATE_VOICE_POST_CALL_SMS_WRAPUP',
  'GATE_SMS_AGENT_LEGAL',
  'GATE_SMS_AGENT_BILLING_DISPUTES',
  'GATE_SMS_AGENT_CHEMICAL_MEDICAL',
  'GATE_SMS_AGENT_COMPLAINTS',
  'GATE_PROACTIVE_LINETYPE_LOOKUP',
];

beforeEach(() => {
  jest.clearAllMocks();
  for (const k of ENV_KEYS) {
    SAVED_ENV[k] = process.env[k];
    delete process.env[k];
  }
  readCachedLineType.mockResolvedValue({ state: 'miss' });
  callVetoesForNumber.mockResolvedValue({ doNotContact: false, smsDeclined: false });
  sendCustomerMessage.mockResolvedValue({ sent: true, deliveryOutcome: 'accepted', provider: 'twilio', providerMessageId: 'SM123' });
});

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (SAVED_ENV[k] === undefined) delete process.env[k];
    else process.env[k] = SAVED_ENV[k];
  }
});

describe('GATE_VOICE_POST_CALL_SMS_WRAPUP gate boundary', () => {
  test.each([undefined, '', 'false', '1', 'TRUE', 'yes'])(
    'gate value %p fails closed with zero DB reads and zero sends on both stage and confirm',
    async (val) => {
      if (val !== undefined) process.env.GATE_VOICE_POST_CALL_SMS_WRAPUP = val;
      const facts = baseFacts();
      expect(await postCallSms.stageOrDispatchPostCallWrapup(facts)).toEqual({ sent: false, reason: 'gate_off' });
      expect(await postCallSms.confirmRelayCompleteForWrapup(facts.db, { callSid: CALL_SID, sandbox: false }))
        .toEqual({ sent: false, reason: 'gate_off_or_skipped' });
      expect(facts.db).not.toHaveBeenCalled();
      expect(readCachedLineType).not.toHaveBeenCalled();
      expect(sendCustomerMessage).not.toHaveBeenCalled();
    },
  );
});

describe('Deterministic Waves wrap-up copy', () => {
  test('all 4 templates are GSM-7, <= 1 SMS segment, Waves-only, no owner name, and pass comms-lint', () => {
    for (const [outcome, body] of Object.entries(postCallSms.WRAPUP_TEMPLATES)) {
      expect(postCallSms.buildWrapupBody(outcome)).toBe(body);
      expect(body).toContain('Waves');
      expect(body).not.toMatch(/Waves Pest Control|Waves Lawn|Adam/i);
      expect(body).not.toMatch(/shortly|thank you for choosing|reply to this message/i);
      expect(detectEncoding(body).encoding).toBe('GSM_7');
      expect(countSegments(body).segmentCount).toBe(1);
      const lint = lintComms(body, { channel: 'sms', audience: 'customer' });
      expect(lint.pass).toBe(true);
    }
  });
});

describe('Eligibility, bilingual opt-outs, exposure/billing holds, and contact safeguards (gate ON)', () => {
  beforeEach(() => { process.env.GATE_VOICE_POST_CALL_SMS_WRAPUP = 'true'; });

  test.each([
    ['sandbox call', { sandbox: true }],
    ['practice line', { practiceLine: true }],
    ['transferred call', { transferRequested: true }],
    ['unverified caller', { callerVerified: false }],
    ['incomplete account lookup', { accountLookupCompleted: false }],
    ['incomplete predecessor segments on resumed call', { predecessorsComplete: false }],
    ['secondary contact', { isSecondaryContact: true }],
    ['contact restriction latched', { contactRestricted: true }],
    ['unverified third-party booking requester', { bookingUnverifiedRequester: true }],
    ['turn-cap forced close', { turnCapEnded: true }],
    ['pending writes', { pendingWrites: true }],
    ['zero caller turns (dropped)', { callerTurnCount: 0 }],
    ['no completed outcome', { bookingRequested: false, reserviceFiled: false, estimateQueued: false, leadCaptured: false, leadId: null }],
    ['floor-no-lead without booking/reservice/estimate', { bookingRequested: false, reserviceFiled: false, estimateQueued: false, leadCaptured: true, leadId: null }],
  ])('skips %s with zero DB reads and zero sends', async (_label, over) => {
    const facts = baseFacts(over);
    const res = await postCallSms.stageOrDispatchPostCallWrapup(facts);
    expect(res).toEqual({ sent: false, reason: 'ineligible' });
    expect(facts.db).not.toHaveBeenCalled();
    expect(sendCustomerMessage).not.toHaveBeenCalled();
  });

  test.each([
    ['unusable stored from_phone', 'anonymous'],
    ['international 10-digit stored from_phone (+65 Singapore)', '+6512345678'],
  ])('rejects %s from signed call_log.from_phone even if WebSocket frame carries a US number', async (_label, storedFrom) => {
    const db = makeStatefulDb({ fromPhone: storedFrom, initialMeta: { [postCallSms.CONFIRMED_KEY]: CONFIRMED_GEN0 } });
    const res = await postCallSms.stageOrDispatchPostCallWrapup(baseFacts({ db, from: FROM, to: TO }));
    expect(res).toEqual({ sent: false, reason: 'ineligible' });
    expect(db._updates).toHaveLength(0);
    expect(sendCustomerMessage).not.toHaveBeenCalled();
  });

  test('binds SMS recipient and sender strictly to signed call_log.from_phone and to_phone (ignores WebSocket frame numbers)', async () => {
    const db = makeStatefulDb({
      fromPhone: FROM,
      toPhone: TO,
      initialMeta: { [postCallSms.CONFIRMED_KEY]: CONFIRMED_GEN0 },
    });
    const res = await postCallSms.stageOrDispatchPostCallWrapup(baseFacts({
      db,
      from: '+19415559999', // tampered WS frame number — must be ignored
      to: '+19415558888', // tampered WS dialed number — must be ignored
    }));
    expect(res.sent).toBe(true);
    expect(sendCustomerMessage).toHaveBeenCalledWith(expect.objectContaining({
      to: FROM,
      metadata: expect.objectContaining({ fromNumber: TO }),
    }));
  });

  test('honors English + curly-apostrophe + Spanish verbal opt-outs AND prior-leg object turns { text }', async () => {
    const cases = [
      ['Please don\u2019t send me a text after this call.'],
      ['Don\u2019t send me any more texts please.'],
      ['Please don\u2019t send me any texts after this call.'],
      ['Please do not send texts to this number.'],
      ['Opt me out of texts please.'],
      ['I no longer want texts from anyone.'],
      ['Please do not text me, call only.'],
      ['No me envíen mensajes de texto, solo llamada.'],
      ['No quiero mensajes, solo correo por favor.'],
      [{ text: 'Please stop texting me after this call.', at: '2026-11-28T14:00:00Z' }, 'Okay thanks.'],
    ];
    for (const turns of cases) {
      const facts = baseFacts({ callerTurns: turns });
      const res = await postCallSms.stageOrDispatchPostCallWrapup(facts);
      expect(res).toEqual({ sent: false, reason: 'verbal_opt_out' });
      expect(facts.db).not.toHaveBeenCalled();
      expect(sendCustomerMessage).not.toHaveBeenCalled();
    }
  });

  test.each([
    ['legal', 'GATE_SMS_AGENT_LEGAL', 'I am going to talk to my lawyer and sue if this is not fixed.'],
    ['billing_dispute', 'GATE_SMS_AGENT_BILLING_DISPUTES', 'You charged me twice this month!'],
    ['chemical_medical', 'GATE_SMS_AGENT_CHEMICAL_MEDICAL', 'My dog ate the bait after the tech left!'],
    ['chemical_medical', 'GATE_SMS_AGENT_CHEMICAL_MEDICAL', 'My child was exposed to the spray outside.'],
    ['chemical_medical', 'GATE_SMS_AGENT_CHEMICAL_MEDICAL', 'Mi perro comió el cebo en el patio.'],
    ['complaint', 'GATE_SMS_AGENT_COMPLAINTS', 'This is unacceptable, your tech damaged my gate and I want to cancel my plan.'],
    ['complaint', 'GATE_SMS_AGENT_COMPLAINTS', "I'm angry about the damage to our fence."],
    ['complaint', 'GATE_SMS_AGENT_COMPLAINTS', "I'm frustrated and want to cancel."],
  ])('respects SMS hold switch %s (%s): blocks while OFF, allows when ON', async (code, gate, phrase) => {
    const factsOff = baseFacts({ callerTurns: [phrase], callSummary: null });
    const resOff = await postCallSms.stageOrDispatchPostCallWrapup(factsOff);
    expect(resOff).toEqual({ sent: false, reason: `held_${code}` });
    expect(factsOff.db).not.toHaveBeenCalled();
    expect(sendCustomerMessage).not.toHaveBeenCalled();

    process.env[gate] = 'true';
    const db = makeStatefulDb({ initialMeta: { [postCallSms.CONFIRMED_KEY]: CONFIRMED_GEN0 } });
    const resOn = await postCallSms.stageOrDispatchPostCallWrapup(baseFacts({ db, callerTurns: [phrase], callSummary: null }));
    expect(resOn.sent).toBe(true);
    expect(sendCustomerMessage).toHaveBeenCalledTimes(1);
  });

  test('skips wrap-up when earlier calls recorded a prior-call SMS veto or veto lookup fails', async () => {
    callVetoesForNumber.mockResolvedValueOnce({ doNotContact: false, smsDeclined: true });
    const res1 = await postCallSms.stageOrDispatchPostCallWrapup(baseFacts());
    expect(res1).toEqual({ sent: false, reason: 'prior_call_veto' });
    expect(sendCustomerMessage).not.toHaveBeenCalled();

    callVetoesForNumber.mockRejectedValueOnce(new Error('db timeout'));
    const res2 = await postCallSms.stageOrDispatchPostCallWrapup(baseFacts());
    expect(res2).toEqual({ sent: false, reason: 'prior_call_veto' });
    expect(sendCustomerMessage).not.toHaveBeenCalled();
  });

  test('skips wrap-up when captured lead has a different callback phone than the verified caller number', async () => {
    const dbAlt = makeStatefulDb({
      leadById: { phone: '+19415559999', extracted_data: {} },
    });
    const res = await postCallSms.stageOrDispatchPostCallWrapup(baseFacts({ db: dbAlt, leadId: 'lead-alt-1' }));
    expect(res).toEqual({ sent: false, reason: 'persisted_contact_restriction' });
    expect(sendCustomerMessage).not.toHaveBeenCalled();
  });

  test('blocks when phone matches a customer primary or secondary phone in DB while customerId is null (e.g. lookup timeout)', async () => {
    const db = makeStatefulDb({ customerPhoneMatch: { id: 'c-primary' } });
    const res = await postCallSms.stageOrDispatchPostCallWrapup(baseFacts({ db, customerId: null }));
    expect(res).toEqual({ sent: false, reason: 'secondary_or_unmatched_customer' });
    expect(sendCustomerMessage).not.toHaveBeenCalled();
  });

  test('sanitizes DB error logs so bound phone digits never appear in logs', async () => {
    const db = makeStatefulDb({
      customerPhoneError: Object.assign(new Error('select * from customers where phone = 9415550142 failed'), { code: 'ECONNRESET' }),
    });
    const res = await postCallSms.stageOrDispatchPostCallWrapup(baseFacts({ db, customerId: null }));
    expect(res).toEqual({ sent: false, reason: 'secondary_or_unmatched_customer' });
    const logged = logger.warn.mock.calls.map((c) => String(c[0])).join('\n');
    expect(logged).toContain('code=ECONNRESET');
    expect(logged).not.toContain('9415550142');
    expect(logged).not.toContain(FROM);
  });

  test('reads contact restriction from reused lead by leadId even when lead.twilio_call_sid belongs to an older call', async () => {
    const dbReused = makeStatefulDb({
      leadById: { extracted_data: JSON.stringify({ preferred_contact_method: 'email' }) },
      leadByCallSid: null,
    });
    const res = await postCallSms.stageOrDispatchPostCallWrapup(baseFacts({ db: dbReused, leadId: 'lead-reused-99' }));
    expect(res).toEqual({ sent: false, reason: 'persisted_contact_restriction' });
    expect(sendCustomerMessage).not.toHaveBeenCalled();
  });

  test.each(['landline', 'fixedVoip'])('skips cached %s with zero DB claim and zero sends', async (lineType) => {
    readCachedLineType.mockResolvedValueOnce({ state: 'hit', lineType });
    const facts = baseFacts();
    const res = await postCallSms.stageOrDispatchPostCallWrapup(facts);
    expect(res).toEqual({ sent: false, reason: 'non_sms_line' });
    expect(facts.db._updates).toHaveLength(0);
    expect(sendCustomerMessage).not.toHaveBeenCalled();
  });

  test('real checkLineType validator honors skipPaidLineTypeLookup:true (zero Twilio Lookup on cache miss, still blocks cached landline)', async () => {
    const twilioMock = jest.fn(() => { throw new Error('PAID TWILIO LOOKUP MUST NOT RUN'); });
    let realCheckLineType;
    let mockLineDb;
    jest.isolateModules(() => {
      let cachedRow = null;
      mockLineDb = jest.fn(() => ({
        where: () => ({ first: async () => cachedRow }),
      }));
      mockLineDb.setCached = (row) => { cachedRow = row; };
      jest.doMock('../models/db', () => mockLineDb);
      jest.doMock('../config/feature-gates', () => ({
        ...jest.requireActual('../config/feature-gates'),
        isEnabled: () => true,
      }));
      jest.doMock('twilio', () => twilioMock);
      jest.dontMock('../services/messaging/validators/line-type');
      realCheckLineType = require('../services/messaging/validators/line-type').checkLineType;
    });

    mockLineDb.setCached(null);
    const missRes = await realCheckLineType({
      to: FROM,
      channel: 'sms',
      audience: 'lead',
      skipPaidLineTypeLookup: true,
    });
    expect(missRes).toEqual({ ok: true });
    expect(twilioMock).not.toHaveBeenCalled();

    mockLineDb.setCached({ line_type: 'landline' });
    const hitRes = await realCheckLineType({
      to: FROM,
      channel: 'sms',
      audience: 'lead',
      skipPaidLineTypeLookup: true,
    });
    expect(hitRes.ok).toBe(false);
    expect(hitRes.code).toBe('NON_MOBILE_SMS_RECIPIENT');
    expect(twilioMock).not.toHaveBeenCalled();
  });
});

describe('Generation-bound two-event terminal completion barrier', () => {
  beforeEach(() => { process.env.GATE_VOICE_POST_CALL_SMS_WRAPUP = 'true'; });

  test('Order A: end() stages first (waits) -> /relay-complete confirms same generation -> sends ONCE', async () => {
    const db = makeStatefulDb();
    const fence = jest.fn((q) => q);

    const stageRes = await postCallSms.stageOrDispatchPostCallWrapup(baseFacts({
      db,
      fence,
      customerId: 'cust-42',
      bookingRequested: false,
      reserviceFiled: true,
      sessionGeneration: 0,
    }));
    expect(stageRes).toEqual({ sent: false, reason: 'waiting_or_claimed' });
    expect(sendCustomerMessage).not.toHaveBeenCalled();

    const confirmRes = await postCallSms.confirmRelayCompleteForWrapup(db, { callSid: CALL_SID, sandbox: false, generation: 0 });
    expect(confirmRes).toEqual({ sent: true, reason: 'sent', outcome: 'reservice_filed' });
    expect(sendCustomerMessage).toHaveBeenCalledTimes(1);
    expect(sendCustomerMessage).toHaveBeenCalledWith(expect.objectContaining({
      to: FROM,
      body: postCallSms.WRAPUP_TEMPLATES.reservice_filed,
      channel: 'sms',
      audience: 'customer',
      purpose: 'missed_call_followup',
      customerInitiated: true,
      skipPaidLineTypeLookup: true,
      customerId: 'cust-42',
      identityTrustLevel: 'phone_matches_customer',
      entryPoint: postCallSms.ENTRY_POINT,
      metadata: expect.objectContaining({
        call_sid: CALL_SID,
        call_log_id: 'cl-1',
        outcome: 'reservice_filed',
        fromNumber: TO,
      }),
    }));

    const retryRes = await postCallSms.confirmRelayCompleteForWrapup(db, { callSid: CALL_SID, sandbox: false, generation: 0 });
    expect(retryRes).toEqual({ sent: false, reason: 'waiting_or_claimed' });
    expect(sendCustomerMessage).toHaveBeenCalledTimes(1);
  });

  test('rechecks contact restrictions at delayed /relay-complete dispatch and skips if staff switched lead to email-only', async () => {
    const db = makeStatefulDb({ leadById: { phone: FROM, extracted_data: {} } });

    const stageRes = await postCallSms.stageOrDispatchPostCallWrapup(baseFacts({
      db,
      leadId: 'lead-delayed-1',
      sessionGeneration: 0,
    }));
    expect(stageRes).toEqual({ sent: false, reason: 'waiting_or_claimed' });
    expect(sendCustomerMessage).not.toHaveBeenCalled();

    // Staff updates lead to email-only BEFORE /relay-complete arrives
    db._state.leadById = { phone: FROM, extracted_data: { preferred_contact_method: 'email' } };

    const confirmRes = await postCallSms.confirmRelayCompleteForWrapup(db, { callSid: CALL_SID, sandbox: false, generation: 0 });
    expect(confirmRes).toEqual({ sent: false, reason: 'skipped:persisted_contact_restriction' });
    expect(db._row.metadata.post_call_sms_wrapup_outcome).toBe('skipped:persisted_contact_restriction');
    expect(sendCustomerMessage).not.toHaveBeenCalled();
  });

  test('Order B: /relay-complete confirms first (waits) -> end() stages same generation -> dispatches ONCE', async () => {
    const db = makeStatefulDb({ initialMeta: { relay_reconnect_ms: 1700000123 } });

    const confirmRes = await postCallSms.confirmRelayCompleteForWrapup(db, { callSid: CALL_SID, sandbox: false, generation: 1700000123 });
    expect(confirmRes).toEqual({ sent: false, reason: 'waiting_or_claimed' });
    expect(sendCustomerMessage).not.toHaveBeenCalled();

    const stageRes = await postCallSms.stageOrDispatchPostCallWrapup(baseFacts({
      db,
      bookingRequested: false,
      estimateQueued: true,
      sessionGeneration: 1700000123,
    }));
    expect(stageRes).toEqual({ sent: true, reason: 'sent', outcome: 'estimate_queued' });
    expect(sendCustomerMessage).toHaveBeenCalledTimes(1);
  });

  test('reconnected leg with opt-out never dispatches stale leg-0 staged payload when leg-1 completes', async () => {
    const db = makeStatefulDb();

    // Leg 0 staged before disconnect (generation 0)
    await postCallSms.stageOrDispatchPostCallWrapup(baseFacts({ db, sessionGeneration: 0 }));
    expect(sendCustomerMessage).not.toHaveBeenCalled();

    // Leg 1 reconnects (generation 1700000999); caller asks for email only so Leg 1 does NOT stage
    db._row.metadata.relay_reconnect_ms = 1700000999;
    const leg1Res = await postCallSms.stageOrDispatchPostCallWrapup(baseFacts({
      db,
      sessionGeneration: 1700000999,
      callerTurns: ['Actually, email only please.'],
    }));
    expect(leg1Res).toEqual({ sent: false, reason: 'verbal_opt_out' });

    // /relay-complete fires for generation 1700000999 -> generation mismatch against leg-0 ready payload -> ZERO sends
    const confirmRes = await postCallSms.confirmRelayCompleteForWrapup(db, { callSid: CALL_SID, sandbox: false, generation: 1700000999 });
    expect(confirmRes).toEqual({ sent: false, reason: 'waiting_or_claimed' });
    expect(sendCustomerMessage).not.toHaveBeenCalled();
  });

  test('records blocked status from sendCustomerMessage (e.g. STOP suppression) without throwing', async () => {
    sendCustomerMessage.mockResolvedValueOnce({ sent: false, blockedCode: 'SUPPRESSED_OPT_OUT' });
    const db = makeStatefulDb({ initialMeta: { [postCallSms.CONFIRMED_KEY]: CONFIRMED_GEN0 } });
    const res = await postCallSms.stageOrDispatchPostCallWrapup(baseFacts({
      db,
      bookingRequested: false,
      estimateQueued: true,
    }));
    expect(res).toEqual({ sent: false, reason: 'blocked:SUPPRESSED_OPT_OUT', outcome: 'estimate_queued' });
    expect(db._row.metadata.post_call_sms_wrapup_outcome).toBe('blocked:SUPPRESSED_OPT_OUT');
  });

  test('never throws if sendCustomerMessage rejects', async () => {
    sendCustomerMessage.mockRejectedValueOnce(new Error('twilio timeout'));
    const db = makeStatefulDb({ initialMeta: { [postCallSms.CONFIRMED_KEY]: CONFIRMED_GEN0 } });
    const res = await postCallSms.stageOrDispatchPostCallWrapup(baseFacts({ db }));
    expect(res).toEqual({ sent: false, reason: 'error' });
  });
});
