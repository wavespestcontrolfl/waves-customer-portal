/**
 * Staff-forwarded internal Caller ID (GATE_STAFF_FORWARD_INTERNAL_CALLER_ID,
 * owner 2026-12-07 "ok do both"):
 * - Resolver strictly requires TWILIO_NUMBERS.internalAlertLine() (never falls back
 *   to customer-facing mainLine 5749) and logs an error when misconfigured.
 * - appendStaffRingDial sets <Dial callerId="..."> when enabled; gate-off is byte-identical.
 * - placeStaffLegs in call-conference-path uses internalCallerId as `from` (no CallToken).
 * - placeTransferCall in call-hold uses internalCallerId as `from`.
 * - rejectInternalForwardCallback intercepts inbound callbacks to the dedicated internal line
 *   on POST /voice with a short informational hangup (no ring loop).
 * - logGateStatus warns loudly on boot if the gate is enabled without a dedicated internal line.
 */
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/twilio-failure-alerts', () => ({ alertTwilioFailure: jest.fn(() => Promise.resolve()), isFailureStatus: jest.fn(() => false) }));
jest.mock('../services/conversations', () => ({ recordTouchpoint: jest.fn(() => Promise.resolve()), syncVoiceMessageForCall: jest.fn() }));
jest.mock('../services/voice-agent/relay-server', () => ({ isRelayAttached: jest.fn(() => false) }));
jest.mock('../services/call-recording-processor', () => ({ recoverRecordingForCall: jest.fn() }));
jest.mock('../services/live-call-transcription', () => ({
  ...jest.requireActual('../services/live-call-transcription'),
  startLiveTranscription: jest.fn(async () => ({ started: true })),
}));

const mockTw = { api: null };
jest.mock('twilio', () => {
  const actual = jest.requireActual('twilio');
  const factory = jest.fn(() => mockTw.api);
  factory.twiml = actual.twiml;
  return factory;
});

const twilio = require('twilio');
const VoiceResponse = twilio.twiml.VoiceResponse;
const db = require('../models/db');
const logger = require('../services/logger');
const TWILIO_NUMBERS = require('../config/twilio-numbers');
const featureGates = require('../config/feature-gates');
const { staffForwardInternalCallerId } = require('../services/staff-forward-caller-id');
const cp = require('../services/call-conference-path');
const callHold = require('../services/call-hold');
const voiceRouter = require('../routes/twilio-voice-webhook');

const INTERNAL_LINE = '+19415550199';
const SID = `CA${'a'.repeat(32)}`;
const LEG0 = `CA${'0'.repeat(31)}1`;
const LEG1 = `CA${'0'.repeat(31)}2`;
const XML = '<?xml version="1.0" encoding="UTF-8"?>';

const SAVED_ENV = {
  gate: process.env.GATE_STAFF_FORWARD_INTERNAL_CALLER_ID,
  internal: process.env.INTERNAL_ALERT_CALLER_ID,
  transferTo: process.env.CALL_TRANSFER_TO,
};

function restoreEnv() {
  if (SAVED_ENV.gate === undefined) delete process.env.GATE_STAFF_FORWARD_INTERNAL_CALLER_ID;
  else process.env.GATE_STAFF_FORWARD_INTERNAL_CALLER_ID = SAVED_ENV.gate;
  if (SAVED_ENV.internal === undefined) delete process.env.INTERNAL_ALERT_CALLER_ID;
  else process.env.INTERNAL_ALERT_CALLER_ID = SAVED_ENV.internal;
  if (SAVED_ENV.transferTo === undefined) delete process.env.CALL_TRANSFER_TO;
  else process.env.CALL_TRANSFER_TO = SAVED_ENV.transferTo;
}

function fakeTwilio() {
  const created = [];
  const calls = jest.fn(() => ({
    update: jest.fn(async () => ({})),
    fetch: jest.fn(async () => ({ status: 'in-progress' })),
  }));
  calls.create = jest.fn(async (params) => {
    created.push(params);
    return { sid: [LEG0, LEG1][created.length - 1] || LEG1 };
  });
  mockTw.api = { calls };
  return created;
}

function primeSimpleDb({ firstRow = { status: 'in-progress', metadata: { conference_path: { legs: { 0: {}, 1: {} } } } } } = {}) {
  const chain = {
    where: jest.fn(() => chain),
    whereRaw: jest.fn(() => chain),
    first: jest.fn(async () => firstRow),
    update: jest.fn(async () => 1),
  };
  db.mockImplementation(() => chain);
  db.raw = jest.fn((sql, bindings) => ({ sql, bindings }));
  return chain;
}

beforeEach(() => {
  jest.clearAllMocks();
  delete process.env.GATE_STAFF_FORWARD_INTERNAL_CALLER_ID;
  delete process.env.INTERNAL_ALERT_CALLER_ID;
  delete process.env.CALL_TRANSFER_TO;
});

afterAll(() => {
  restoreEnv();
});

describe('staffForwardInternalCallerId resolver + gate reader', () => {
  test('gate reader is strict true only', () => {
    expect(featureGates.staffForwardInternalCallerIdLive()).toBe(false);
    process.env.GATE_STAFF_FORWARD_INTERNAL_CALLER_ID = 'TRUE';
    expect(featureGates.staffForwardInternalCallerIdLive()).toBe(false);
    process.env.GATE_STAFF_FORWARD_INTERNAL_CALLER_ID = '1';
    expect(featureGates.staffForwardInternalCallerIdLive()).toBe(false);
    process.env.GATE_STAFF_FORWARD_INTERNAL_CALLER_ID = 'true';
    expect(featureGates.staffForwardInternalCallerIdLive()).toBe(true);
  });

  test('returns null silently when gate is off even if INTERNAL_ALERT_CALLER_ID is set', () => {
    process.env.INTERNAL_ALERT_CALLER_ID = INTERNAL_LINE;
    expect(staffForwardInternalCallerId()).toBeNull();
    expect(logger.error).not.toHaveBeenCalled();
  });

  test('returns dedicated INTERNAL_ALERT_CALLER_ID when gate is true', () => {
    process.env.GATE_STAFF_FORWARD_INTERNAL_CALLER_ID = 'true';
    process.env.INTERNAL_ALERT_CALLER_ID = INTERNAL_LINE;
    expect(staffForwardInternalCallerId()).toBe(INTERNAL_LINE);
    expect(logger.error).not.toHaveBeenCalled();
  });

  test('NEVER falls back to customer-facing mainLine 5749 or registered lines; logs error and fails open', () => {
    process.env.GATE_STAFF_FORWARD_INTERNAL_CALLER_ID = 'true';
    for (const bad of [undefined, '', '9415550199', TWILIO_NUMBERS.mainLine.number, TWILIO_NUMBERS.locations.bradenton.number, TWILIO_NUMBERS.fieldTech[0].number]) {
      jest.clearAllMocks();
      if (bad === undefined) delete process.env.INTERNAL_ALERT_CALLER_ID;
      else process.env.INTERNAL_ALERT_CALLER_ID = bad;
      expect(staffForwardInternalCallerId()).toBeNull();
      expect(logger.error).toHaveBeenCalledTimes(1);
      expect(logger.error.mock.calls[0][0]).toContain('GATE_STAFF_FORWARD_INTERNAL_CALLER_ID');
    }
  });

  test('boot logGateStatus logs an error when gate is enabled without a dedicated internal line', () => {
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    try {
      process.env.GATE_STAFF_FORWARD_INTERNAL_CALLER_ID = 'true';
      delete process.env.INTERNAL_ALERT_CALLER_ID;
      featureGates.logGateStatus();
      expect(logger.error).toHaveBeenCalledTimes(1);
      expect(logger.error.mock.calls[0][0]).toContain('GATE_STAFF_FORWARD_INTERNAL_CALLER_ID');

      logger.error.mockClear();
      process.env.INTERNAL_ALERT_CALLER_ID = INTERNAL_LINE;
      featureGates.logGateStatus();
      expect(logger.error).not.toHaveBeenCalled();
    } finally {
      logSpy.mockRestore();
    }
  });
});

describe('appendStaffRingDial classic <Dial>', () => {
  const { appendStaffRingDial } = voiceRouter._test;
  const NUMBERS = ['+19415550001', '+19415550002'];

  test('gate off omits callerId (byte-identical to main)', () => {
    process.env.INTERNAL_ALERT_CALLER_ID = INTERNAL_LINE;
    const twiml = new VoiceResponse();
    appendStaffRingDial(twiml, NUMBERS, 25);
    expect(twiml.toString()).toBe(
      `${XML}<Response><Dial record="record-from-answer-dual" recordingStatusCallback="/api/webhooks/twilio/recording-status" recordingStatusCallbackEvent="completed" timeout="25" action="/api/webhooks/twilio/call-complete" answerOnBridge="true"><Number url="/api/webhooks/twilio/inbound-forward-screen" method="POST">+19415550001</Number><Number url="/api/webhooks/twilio/inbound-forward-screen" method="POST">+19415550002</Number></Dial></Response>`,
    );
  });

  test('gate on sets callerId to dedicated internal line on classic, Spanish, and tech_line dials', () => {
    process.env.GATE_STAFF_FORWARD_INTERNAL_CALLER_ID = 'true';
    process.env.INTERNAL_ALERT_CALLER_ID = INTERNAL_LINE;
    const office = new VoiceResponse();
    appendStaffRingDial(office, NUMBERS, 25);
    expect(office.toString()).toContain(`callerId="${INTERNAL_LINE}"`);

    const tech = new VoiceResponse();
    appendStaffRingDial(tech, ['+19415550101'], 20, { stage: 'tech_line', language: 'es-US' });
    expect(tech.toString()).toContain(`callerId="${INTERNAL_LINE}"`);
    expect(tech.toString()).toContain('action="/api/webhooks/twilio/call-complete?stage=tech_line&amp;lang=es"');
  });

  test('gate on with mainLine configured as INTERNAL_ALERT_CALLER_ID refuses to emit 5749', () => {
    process.env.GATE_STAFF_FORWARD_INTERNAL_CALLER_ID = 'true';
    process.env.INTERNAL_ALERT_CALLER_ID = TWILIO_NUMBERS.mainLine.number;
    const twiml = new VoiceResponse();
    appendStaffRingDial(twiml, NUMBERS, 25);
    expect(twiml.toString()).not.toContain('callerId=');
    expect(twiml.toString()).not.toContain(TWILIO_NUMBERS.mainLine.number);
  });
});

describe('conference placeStaffLegs + warm-transfer placeTransferCall', () => {
  test('placeStaffLegs uses dedicated internal line and omits CallToken when gate is on', async () => {
    process.env.GATE_STAFF_FORWARD_INTERNAL_CALLER_ID = 'true';
    process.env.INTERNAL_ALERT_CALLER_ID = INTERNAL_LINE;
    primeSimpleDb();
    const created = fakeTwilio();

    const placed = await cp.placeStaffLegs({
      callSid: SID,
      numbers: ['+19415550001', '+19415550002'],
      ringTimeoutSec: 25,
      callerFrom: '+19415550100',
      wavesLine: '+19412972606',
      callToken: 'tok-abc',
    });

    expect(placed).toEqual([LEG0, LEG1]);
    expect(created).toHaveLength(2);
    for (const req of created) {
      expect(req.from).toBe(INTERNAL_LINE);
      expect(req.callToken).toBeUndefined();
    }
  });

  test('placeStaffLegs fails open to passthrough once (logs single error) if INTERNAL_ALERT_CALLER_ID is unset', async () => {
    process.env.GATE_STAFF_FORWARD_INTERNAL_CALLER_ID = 'true';
    primeSimpleDb();
    const created = fakeTwilio();

    await cp.placeStaffLegs({
      callSid: SID,
      numbers: ['+19415550001', '+19415550002'],
      ringTimeoutSec: 25,
      callerFrom: '+19415550100',
      wavesLine: '+19412972606',
      callToken: 'tok-abc',
    });

    expect(logger.error).toHaveBeenCalledTimes(1);
    expect(created[0].from).toBe('+19415550100');
    expect(created[0].callToken).toBe('tok-abc');
  });

  test('placeStaffLegs retries with caller passthrough on definitive 4xx refusal of internal caller ID, never on 5xx/network error', async () => {
    process.env.GATE_STAFF_FORWARD_INTERNAL_CALLER_ID = 'true';
    process.env.INTERNAL_ALERT_CALLER_ID = INTERNAL_LINE;
    primeSimpleDb();
    const created = fakeTwilio();
    mockTw.api.calls.create
      .mockImplementationOnce(async (p) => { created.push(p); throw Object.assign(new Error('unowned From'), { status: 400, code: 21212 }); })
      .mockImplementationOnce(async (p) => { created.push(p); return { sid: LEG0 }; });

    const placed = await cp.placeStaffLegs({
      callSid: SID,
      numbers: ['+19415550001'],
      ringTimeoutSec: 25,
      callerFrom: '+19415550100',
      wavesLine: '+19412972606',
      callToken: 'tok-abc',
    });

    expect(placed).toEqual([LEG0]);
    expect(created).toHaveLength(2);
    expect(created[0].from).toBe(INTERNAL_LINE);
    expect(created[1].from).toBe('+19415550100');
    expect(created[1].callToken).toBe('tok-abc');

    // Ambiguous network error must NOT retry (prevents double-ring).
    const createdNet = fakeTwilio();
    mockTw.api.calls.create.mockImplementationOnce(async (p) => {
      createdNet.push(p);
      throw Object.assign(new Error('socket reset'), { code: 'ECONNRESET' });
    });
    const placedNet = await cp.placeStaffLegs({
      callSid: SID,
      numbers: ['+19415550001'],
      ringTimeoutSec: 25,
      callerFrom: '+19415550100',
      wavesLine: '+19412972606',
      callToken: 'tok-abc',
    });
    expect(placedNet).toEqual([]);
    expect(createdNet).toHaveLength(1);
  });

  test('placeTransferCall uses dedicated internal line when gate is on and falls back to Waves line on 4xx refusal', async () => {
    process.env.GATE_STAFF_FORWARD_INTERNAL_CALLER_ID = 'true';
    process.env.INTERNAL_ALERT_CALLER_ID = INTERNAL_LINE;
    process.env.CALL_TRANSFER_TO = '+19415550001';
    const chain = primeSimpleDb({ firstRow: { to_phone: '+19412972606' } });
    // decide() runs db.transaction — stub transaction to return a clean transfer_placed outcome
    db.transaction = jest.fn(async (fn) => fn(Object.assign(jest.fn(() => chain), { raw: db.raw })));
    const created = fakeTwilio();

    const outcome = await callHold._test.placeTransferCall(SID, 1);
    expect(created).toHaveLength(1);
    expect(created[0].from).toBe(INTERNAL_LINE);
    expect(created[0].to).toBe('+19415550001');
    expect(['ringing', 'failed']).toContain(outcome);

    const createdRetry = fakeTwilio();
    mockTw.api.calls.create
      .mockImplementationOnce(async (p) => { createdRetry.push(p); throw Object.assign(new Error('bad From'), { status: 400, code: 21212 }); })
      .mockImplementationOnce(async (p) => { createdRetry.push(p); return { sid: LEG0 }; });
    await callHold._test.placeTransferCall(SID, 2);
    expect(createdRetry).toHaveLength(2);
    expect(createdRetry[0].from).toBe(INTERNAL_LINE);
    expect(createdRetry[1].from).toBe('+19412972606');
  });
});

describe('rejectInternalForwardCallback + skipInternalForwardCallbackStatus guards', () => {
  const { rejectInternalForwardCallback, skipInternalForwardCallbackStatus, rejectedInternalForwardSids } = voiceRouter._test;
  const { recordTouchpoint } = require('../services/conversations');

  beforeEach(() => {
    rejectedInternalForwardSids.clear();
  });

  function makeRes() {
    const res = { statusCode: null, body: null, contentType: null };
    res.type = jest.fn((t) => { res.contentType = t; return res; });
    res.send = jest.fn((b) => { res.body = b; return res; });
    res.sendStatus = jest.fn((c) => { res.statusCode = c; return res; });
    return res;
  }

  test('passes through when gate is off or To is any other Waves line', async () => {
    const next = jest.fn();
    process.env.INTERNAL_ALERT_CALLER_ID = INTERNAL_LINE;
    rejectInternalForwardCallback({ method: 'POST', body: { To: INTERNAL_LINE, CallSid: SID } }, makeRes(), next);
    expect(next).toHaveBeenCalledTimes(1);

    next.mockClear();
    await skipInternalForwardCallbackStatus({ method: 'POST', body: { To: INTERNAL_LINE, Direction: 'inbound', CallSid: SID }, query: {} }, makeRes(), next);
    expect(next).toHaveBeenCalledTimes(1);

    next.mockClear();
    process.env.GATE_STAFF_FORWARD_INTERNAL_CALLER_ID = 'true';
    rejectInternalForwardCallback({ method: 'POST', body: { To: TWILIO_NUMBERS.mainLine.number, CallSid: SID } }, makeRes(), next);
    expect(next).toHaveBeenCalledTimes(1);

    next.mockClear();
    await skipInternalForwardCallbackStatus({ method: 'POST', body: { To: TWILIO_NUMBERS.mainLine.number, Direction: 'inbound', CallSid: SID }, query: {} }, makeRes(), next);
    expect(next).toHaveBeenCalledTimes(1);
  });

  test('outbound /call-status (or callLogId query) is never skipped', async () => {
    process.env.GATE_STAFF_FORWARD_INTERNAL_CALLER_ID = 'true';
    process.env.INTERNAL_ALERT_CALLER_ID = INTERNAL_LINE;
    for (const req of [
      { method: 'POST', body: { To: INTERNAL_LINE, Direction: 'outbound-api', CallSid: SID }, query: {} },
      { method: 'POST', body: { To: INTERNAL_LINE, Direction: 'outbound-dial', CallSid: SID }, query: {} },
      { method: 'POST', body: { To: INTERNAL_LINE, Direction: 'inbound', CallSid: SID }, query: { callLogId: '123' } },
    ]) {
      const next = jest.fn();
      await skipInternalForwardCallbackStatus(req, makeRes(), next);
      expect(next).toHaveBeenCalledTimes(1);
    }
  });

  test('preserves /voice rejection across /call-status even if the gate flips off mid-call', async () => {
    process.env.GATE_STAFF_FORWARD_INTERNAL_CALLER_ID = 'true';
    process.env.INTERNAL_ALERT_CALLER_ID = INTERNAL_LINE;
    const voiceRes = makeRes();
    const voiceNext = jest.fn();
    rejectInternalForwardCallback({ method: 'POST', body: { To: INTERNAL_LINE, From: '+19415550001', Direction: 'inbound', CallSid: SID } }, voiceRes, voiceNext);
    expect(voiceNext).not.toHaveBeenCalled();
    expect(voiceRes.contentType).toBe('text/xml');
    expect(voiceRes.body).toContain('<Say voice="Polly.Joanna-Neural">');
    expect(voiceRes.body).toContain('941-297-5749');
    expect(voiceRes.body).toContain('Waves Admin app');
    expect(voiceRes.body).toContain('<Hangup/>');
    expect(voiceRes.body).not.toContain('<Dial');

    // Flip gate OFF before /call-status lands: CallSid was rejected at /voice so it must still skip.
    delete process.env.GATE_STAFF_FORWARD_INTERNAL_CALLER_ID;
    const statusRes = makeRes();
    const statusNext = jest.fn();
    await skipInternalForwardCallbackStatus({ method: 'POST', body: { To: INTERNAL_LINE, From: '+19415550001', Direction: 'inbound', CallStatus: 'completed', CallDuration: '5', CallSid: SID }, query: {} }, statusRes, statusNext);
    expect(statusNext).not.toHaveBeenCalled();
    expect(statusRes.statusCode).toBe(200);
    expect(db).not.toHaveBeenCalled();
    expect(recordTouchpoint).not.toHaveBeenCalled();
  });

  test('gate flipped ON mid-call still settles /call-status for an existing call_log row, and skips if no row exists', async () => {
    process.env.GATE_STAFF_FORWARD_INTERNAL_CALLER_ID = 'true';
    process.env.INTERNAL_ALERT_CALLER_ID = INTERNAL_LINE;

    // Existing row admitted before flip -> let /call-status settle it.
    primeSimpleDb({ firstRow: { id: 'existing-row' } });
    const settleNext = jest.fn();
    await skipInternalForwardCallbackStatus({ method: 'POST', body: { To: INTERNAL_LINE, Direction: 'inbound', CallSid: SID }, query: {} }, makeRes(), settleNext);
    expect(settleNext).toHaveBeenCalledTimes(1);

    // No existing row (e.g. post-restart after /voice rejected it) -> ack 200 and skip.
    primeSimpleDb({ firstRow: null });
    const skipRes = makeRes();
    const skipNext = jest.fn();
    await skipInternalForwardCallbackStatus({ method: 'POST', body: { To: INTERNAL_LINE, Direction: 'inbound', CallSid: LEG0 }, query: {} }, skipRes, skipNext);
    expect(skipNext).not.toHaveBeenCalled();
    expect(skipRes.statusCode).toBe(200);
  });

  test('both middlewares are mounted ahead of POST /voice and POST /call-status on voiceRouter', () => {
    const idxVoiceMw = voiceRouter.stack.findIndex((l) => l.handle === rejectInternalForwardCallback);
    const idxVoice = voiceRouter.stack.findIndex((l) => l.route && l.route.path === '/voice');
    expect(idxVoiceMw).toBeGreaterThanOrEqual(0);
    expect(idxVoice).toBeGreaterThan(idxVoiceMw);

    const idxStatusMw = voiceRouter.stack.findIndex((l) => l.handle === skipInternalForwardCallbackStatus);
    const idxStatus = voiceRouter.stack.findIndex((l) => l.route && l.route.path === '/call-status');
    expect(idxStatusMw).toBeGreaterThanOrEqual(0);
    expect(idxStatus).toBeGreaterThan(idxStatusMw);
  });
});
