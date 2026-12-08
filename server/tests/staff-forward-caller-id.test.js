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

  test('placeTransferCall uses dedicated internal line when gate is on and skips call_log to_phone lookup', async () => {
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
  });
});

describe('rejectInternalForwardCallback self-callback guard on POST /voice', () => {
  const { rejectInternalForwardCallback } = voiceRouter._test;

  function makeRes() {
    const res = { body: null, contentType: null };
    res.type = jest.fn((t) => { res.contentType = t; return res; });
    res.send = jest.fn((b) => { res.body = b; return res; });
    return res;
  }

  test('passes through when gate is off or To is any other Waves line', () => {
    const next = jest.fn();
    process.env.INTERNAL_ALERT_CALLER_ID = INTERNAL_LINE;
    rejectInternalForwardCallback({ method: 'POST', body: { To: INTERNAL_LINE, CallSid: SID } }, makeRes(), next);
    expect(next).toHaveBeenCalledTimes(1);

    next.mockClear();
    process.env.GATE_STAFF_FORWARD_INTERNAL_CALLER_ID = 'true';
    rejectInternalForwardCallback({ method: 'POST', body: { To: TWILIO_NUMBERS.mainLine.number, CallSid: SID } }, makeRes(), next);
    expect(next).toHaveBeenCalledTimes(1);
  });

  test('intercepts POST /voice to the dedicated internal line with informational Say + Hangup', () => {
    process.env.GATE_STAFF_FORWARD_INTERNAL_CALLER_ID = 'true';
    process.env.INTERNAL_ALERT_CALLER_ID = INTERNAL_LINE;
    const res = makeRes();
    const next = jest.fn();

    rejectInternalForwardCallback({ method: 'POST', body: { To: INTERNAL_LINE, From: '+19415550001', CallSid: SID } }, res, next);
    expect(next).not.toHaveBeenCalled();
    expect(res.contentType).toBe('text/xml');
    expect(res.body).toContain('<Say voice="Polly.Joanna-Neural">');
    expect(res.body).toContain('941-297-5749');
    expect(res.body).toContain('Waves Admin app');
    expect(res.body).toContain('<Hangup/>');
    expect(res.body).not.toContain('<Dial');
  });

  test('middleware is mounted ahead of POST /voice on voiceRouter', () => {
    const idxMw = voiceRouter.stack.findIndex((l) => l.handle === rejectInternalForwardCallback);
    const idxVoice = voiceRouter.stack.findIndex((l) => l.route && l.route.path === '/voice');
    expect(idxMw).toBeGreaterThanOrEqual(0);
    expect(idxVoice).toBeGreaterThan(idxMw);
  });
});
