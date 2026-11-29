'use strict';

/**
 * Post-call wrap-up SMS (GATE_VOICE_POST_CALL_SMS_WRAPUP — dark by default).
 * Proves:
 *  - Gate OFF -> zero DB reads, zero sends
 *  - Every ineligible session (sandbox, practiceLine, unverified, transferred,
 *    secondary contact, silent, pending writes, contactRestricted, no outcome)
 *    returns immediately with zero DB reads and zero sends
 *  - All 4 completed outcomes render deterministic GSM-7 <=1-segment Waves copy
 *    ("Waves" only, no owner name, passes lintComms)
 *  - Verbal opt-out, persisted lead DNC/email-only, and all 4 SMS hold switches
 *    block the wrap-up SMS cleanly
 *  - Cached landline / fixedVoip skips with zero paid Lookup and zero sends
 *  - Atomic DB claim returning 0 rows prevents duplicate / superseded sends
 *  - Canonical sendCustomerMessage runs with customerInitiated:true and stamps outcome
 */

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/messaging/send-customer-message', () => ({
  sendCustomerMessage: jest.fn(),
}));
jest.mock('../services/messaging/validators/line-type', () => ({
  readCachedLineType: jest.fn(async () => ({ state: 'miss' })),
  NON_SMS_LINE_TYPES: new Set(['landline', 'fixedVoip']),
}));

const { sendCustomerMessage } = require('../services/messaging/send-customer-message');
const { readCachedLineType } = require('../services/messaging/validators/line-type');
const { countSegments, detectEncoding } = require('../services/messaging/segment-counter');
const { lintComms } = require('../services/comms-lint');
const postCallSms = require('../services/voice-agent/relay-post-call-sms');

const CALL_SID = 'CA-wrapup-1';
const FROM = '+19415550142';
const TO = '+19412691697';

function makeDb({ leadRow = null, claimRows = [{ id: 'cl-1' }] } = {}) {
  const leadChain = {
    where: jest.fn(() => leadChain),
    whereNull: jest.fn(() => leadChain),
    first: jest.fn(async () => leadRow),
  };
  const callLogUpdates = [];
  const callLogChain = {
    where: jest.fn(() => callLogChain),
    whereRaw: jest.fn(() => callLogChain),
    whereNull: jest.fn(() => callLogChain),
    orWhereRaw: jest.fn(() => callLogChain),
    update: jest.fn(async (payload, returning) => {
      callLogUpdates.push({ payload, returning });
      return returning ? claimRows : 1;
    }),
  };
  const db = jest.fn((table) => (table === 'leads' ? leadChain : callLogChain));
  db.raw = jest.fn((sql, bindings) => ({ __raw: sql, bindings }));
  db._leadChain = leadChain;
  db._callLogChain = callLogChain;
  db._callLogUpdates = callLogUpdates;
  return db;
}

function baseFacts(over = {}) {
  return {
    db: makeDb(),
    callSid: CALL_SID,
    from: FROM,
    to: TO,
    sandbox: false,
    practiceLine: false,
    callerVerified: true,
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

const SAVED_ENV = {};
const ENV_KEYS = [
  'GATE_VOICE_POST_CALL_SMS_WRAPUP',
  'GATE_SMS_AGENT_LEGAL',
  'GATE_SMS_AGENT_BILLING_DISPUTES',
  'GATE_SMS_AGENT_CHEMICAL_MEDICAL',
  'GATE_SMS_AGENT_COMPLAINTS',
];

beforeEach(() => {
  jest.clearAllMocks();
  for (const k of ENV_KEYS) {
    SAVED_ENV[k] = process.env[k];
    delete process.env[k];
  }
  readCachedLineType.mockResolvedValue({ state: 'miss' });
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
    'gate value %p fails closed with zero DB reads and zero sends',
    async (val) => {
      if (val !== undefined) process.env.GATE_VOICE_POST_CALL_SMS_WRAPUP = val;
      const facts = baseFacts();
      const res = await postCallSms.sendPostCallWrapupSms(facts);
      expect(res).toEqual({ sent: false, reason: 'gate_off' });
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

describe('Eligibility and safety guards (gate ON)', () => {
  beforeEach(() => { process.env.GATE_VOICE_POST_CALL_SMS_WRAPUP = 'true'; });

  test.each([
    ['sandbox call', { sandbox: true }],
    ['practice line', { practiceLine: true }],
    ['transferred call', { transferRequested: true }],
    ['unverified caller', { callerVerified: false }],
    ['secondary contact', { isSecondaryContact: true }],
    ['contact restriction latched', { contactRestricted: true }],
    ['pending writes', { pendingWrites: true }],
    ['zero caller turns (dropped)', { callerTurnCount: 0 }],
    ['no completed outcome', { bookingRequested: false, reserviceFiled: false, estimateQueued: false, leadCaptured: false, leadId: null }],
    ['floor-no-lead without booking/reservice/estimate', { bookingRequested: false, reserviceFiled: false, estimateQueued: false, leadCaptured: true, leadId: null }],
    ['unusable phone', { from: 'anonymous' }],
  ])('skips %s with zero DB reads and zero sends', async (_label, over) => {
    const facts = baseFacts(over);
    const res = await postCallSms.sendPostCallWrapupSms(facts);
    expect(res).toEqual({ sent: false, reason: 'ineligible' });
    expect(facts.db).not.toHaveBeenCalled();
    expect(sendCustomerMessage).not.toHaveBeenCalled();
  });

  test('verbal do-not-text or email-only caller speech skips with zero sends', async () => {
    for (const line of ['Please do not text me, call only.', 'I prefer email only please.', 'Stop texting this number.']) {
      const facts = baseFacts({ callerTurns: [line] });
      const res = await postCallSms.sendPostCallWrapupSms(facts);
      expect(res).toEqual({ sent: false, reason: 'verbal_opt_out' });
      expect(facts.db).not.toHaveBeenCalled();
      expect(sendCustomerMessage).not.toHaveBeenCalled();
    }
  });

  test.each([
    ['legal', 'GATE_SMS_AGENT_LEGAL', 'I am going to talk to my lawyer and sue if this is not fixed.'],
    ['billing_dispute', 'GATE_SMS_AGENT_BILLING_DISPUTES', 'You overcharged me and I want a chargeback on my card.'],
    ['chemical_medical', 'GATE_SMS_AGENT_CHEMICAL_MEDICAL', 'My dog got sick from the spray and went to the vet visit.'],
    ['complaint', 'GATE_SMS_AGENT_COMPLAINTS', 'This is unacceptable, your tech damaged my gate and I want to cancel my plan.'],
  ])('respects SMS hold switch %s (%s): blocks while OFF, allows when ON', async (code, gate, phrase) => {
    const factsOff = baseFacts({ callerTurns: [phrase] });
    const resOff = await postCallSms.sendPostCallWrapupSms(factsOff);
    expect(resOff).toEqual({ sent: false, reason: `held_${code}` });
    expect(factsOff.db).not.toHaveBeenCalled();
    expect(sendCustomerMessage).not.toHaveBeenCalled();

    process.env[gate] = 'true';
    const factsOn = baseFacts({ callerTurns: [phrase] });
    const resOn = await postCallSms.sendPostCallWrapupSms(factsOn);
    expect(resOn.sent).toBe(true);
    expect(sendCustomerMessage).toHaveBeenCalledTimes(1);
  });

  test.each(['landline', 'fixedVoip'])('skips cached %s with zero DB claim and zero sends', async (lineType) => {
    readCachedLineType.mockResolvedValueOnce({ state: 'hit', lineType });
    const facts = baseFacts();
    const res = await postCallSms.sendPostCallWrapupSms(facts);
    expect(res).toEqual({ sent: false, reason: 'non_sms_line' });
    expect(facts.db).not.toHaveBeenCalled();
    expect(sendCustomerMessage).not.toHaveBeenCalled();
  });

  test('persisted lead do_not_contact_request or email-only preference skips before claiming', async () => {
    const dbDnc = makeDb({ leadRow: { extracted_data: JSON.stringify({ do_not_contact_request: true }) } });
    const res1 = await postCallSms.sendPostCallWrapupSms(baseFacts({ db: dbDnc }));
    expect(res1).toEqual({ sent: false, reason: 'persisted_contact_restriction' });
    expect(dbDnc._callLogChain.update).not.toHaveBeenCalled();
    expect(sendCustomerMessage).not.toHaveBeenCalled();

    const dbEmail = makeDb({ leadRow: { extracted_data: { preferred_contact_method: 'email' } } });
    const res2 = await postCallSms.sendPostCallWrapupSms(baseFacts({ db: dbEmail }));
    expect(res2).toEqual({ sent: false, reason: 'persisted_contact_restriction' });
    expect(sendCustomerMessage).not.toHaveBeenCalled();
  });

  test('atomic claim returning 0 rows (duplicate/superseded/non-ai_handled) sends nothing', async () => {
    const db = makeDb({ claimRows: [] });
    const res = await postCallSms.sendPostCallWrapupSms(baseFacts({ db }));
    expect(res).toEqual({ sent: false, reason: 'not_claimed' });
    expect(sendCustomerMessage).not.toHaveBeenCalled();
  });
});

describe('Canonical post-call SMS send (gate ON)', () => {
  beforeEach(() => { process.env.GATE_VOICE_POST_CALL_SMS_WRAPUP = 'true'; });

  test('sends through sendCustomerMessage with customerInitiated:true, missed_call_followup, and stamps outcome', async () => {
    const db = makeDb();
    const fence = jest.fn((q) => q);
    const res = await postCallSms.sendPostCallWrapupSms(baseFacts({
      db,
      fence,
      customerId: 'cust-42',
      bookingRequested: false,
      reserviceFiled: true,
    }));

    expect(res).toEqual({ sent: true, reason: 'sent', outcome: 'reservice_filed' });
    expect(fence).toHaveBeenCalledTimes(1);
    expect(sendCustomerMessage).toHaveBeenCalledWith(expect.objectContaining({
      to: FROM,
      body: postCallSms.WRAPUP_TEMPLATES.reservice_filed,
      channel: 'sms',
      audience: 'customer',
      purpose: 'missed_call_followup',
      customerInitiated: true,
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
    // First update = claim stamp, second update = outcome stamp
    expect(db._callLogUpdates).toHaveLength(2);
  });

  test('records blocked status from sendCustomerMessage (e.g. STOP suppression) without throwing', async () => {
    sendCustomerMessage.mockResolvedValueOnce({ sent: false, blockedCode: 'SUPPRESSED_OPT_OUT' });
    const db = makeDb();
    const res = await postCallSms.sendPostCallWrapupSms(baseFacts({
      db,
      bookingRequested: false,
      estimateQueued: true,
    }));
    expect(res).toEqual({ sent: false, reason: 'blocked:SUPPRESSED_OPT_OUT', outcome: 'estimate_queued' });
    expect(db._callLogUpdates).toHaveLength(2);
  });

  test('never throws if sendCustomerMessage rejects', async () => {
    sendCustomerMessage.mockRejectedValueOnce(new Error('twilio timeout'));
    const res = await postCallSms.sendPostCallWrapupSms(baseFacts());
    expect(res).toEqual({ sent: false, reason: 'error' });
  });
});
