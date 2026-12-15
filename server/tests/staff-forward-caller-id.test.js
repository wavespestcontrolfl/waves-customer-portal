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

function primeSimpleDb({ firstRow = { status: 'in-progress', metadata: { conference_path: { legs: { 0: {}, 1: {} } } } }, webhookRows = new Map() } = {}) {
  const makeChain = (table) => {
    let whereArg = null;
    const chain = {
      where: jest.fn((a, b) => { whereArg = b === undefined ? a : { [a]: b }; return chain; }),
      whereRaw: jest.fn(() => chain),
      first: jest.fn(async () => {
        if (table === 'inbound_webhook_events') {
          const sid = whereArg?.twilio_sid;
          return sid && webhookRows.has(sid) ? { channel: webhookRows.get(sid) } : null;
        }
        return firstRow;
      }),
      insert: jest.fn((row) => ({
        onConflict: jest.fn(() => ({
          ignore: jest.fn(() => {
            const run = async () => {
              if (table === 'inbound_webhook_events' && row?.twilio_sid && !webhookRows.has(row.twilio_sid)) {
                webhookRows.set(row.twilio_sid, row.channel);
                return [{ twilio_sid: row.twilio_sid }];
              }
              return [];
            };
            return { returning: jest.fn(run), then: (ok, bad) => run().then(ok, bad) };
          }),
        })),
      })),
      update: jest.fn(async () => 1),
    };
    return chain;
  };
  db.mockImplementation((table) => makeChain(table));
  db.raw = jest.fn((sql, bindings) => ({ sql, bindings }));
  return { webhookRows };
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

  test('NEVER falls back to customer-facing mainLine 5749, invalid NANP, or registered lines; logs error and fails open', () => {
    process.env.GATE_STAFF_FORWARD_INTERNAL_CALLER_ID = 'true';
    for (const bad of [undefined, '', '9415550199', '+11005551234', '+10115551234', TWILIO_NUMBERS.mainLine.number, TWILIO_NUMBERS.locations.bradenton.number, TWILIO_NUMBERS.fieldTech[0].number]) {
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

  test('placeStaffLegs retries only on Twilio From refusals (21210/21212), never on 429 or socket reset, and marks socket reset ambiguous', async () => {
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
    expect(placed.ambiguous).toBe(false);
    expect(created).toHaveLength(2);
    expect(created[0].from).toBe(INTERNAL_LINE);
    expect(created[1].from).toBe('+19415550100');
    expect(created[1].callToken).toBe('tok-abc');

    // HTTP 429 throttling must NOT trigger a fallback call, and is a confirmed non-placement (not ambiguous).
    const created429 = fakeTwilio();
    mockTw.api.calls.create.mockImplementationOnce(async (p) => {
      created429.push(p);
      throw Object.assign(new Error('Too Many Requests'), { status: 429, code: 20429 });
    });
    const placed429 = await cp.placeStaffLegs({
      callSid: SID,
      numbers: ['+19415550001'],
      ringTimeoutSec: 25,
      callerFrom: '+19415550100',
      wavesLine: '+19412972606',
      callToken: 'tok-abc',
    });
    expect(placed429).toEqual([]);
    expect(placed429.ambiguous).toBe(false);
    expect(created429).toHaveLength(1);

    // Ambiguous network error must NOT retry and must mark result ambiguous so /conference-enter avoids double-ringing.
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
    expect(placedNet.ambiguous).toBe(true);
    expect(createdNet).toHaveLength(1);
  });

  test('/conference-enter keeps caller in Conference on ambiguous socket reset instead of double-ringing classic Dial', async () => {
    const prevConfGate = process.env.GATE_CALL_CONFERENCE_PATH;
    const prevFwd = process.env.WAVES_FALLBACK_FORWARD_NUMBERS;
    process.env.GATE_CALL_CONFERENCE_PATH = 'true';
    process.env.WAVES_FALLBACK_FORWARD_NUMBERS = '+19415550001';
    process.env.GATE_STAFF_FORWARD_INTERNAL_CALLER_ID = 'true';
    process.env.INTERNAL_ALERT_CALLER_ID = INTERNAL_LINE;
    primeSimpleDb();
    fakeTwilio();
    mockTw.api.calls.create.mockRejectedValueOnce(Object.assign(new Error('socket reset'), { code: 'ECONNRESET' }));
    const backstopSpy = jest.spyOn(cp, 'scheduleNoAnswerBackstop').mockImplementation(() => null);
    try {
      const layer = voiceRouter.stack.find((l) => l.route && l.route.path === '/conference-enter');
      const handler = layer.route.stack[layer.route.stack.length - 1].handle;
      const res = { body: null, type: jest.fn(() => res), send: jest.fn((b) => { res.body = b; return res; }) };
      await handler({ query: { ring: '25' }, body: { CallSid: SID, From: '+19415550100', To: '+19412972606' } }, res);
      expect(res.body).toContain('<Conference');
      expect(res.body).not.toContain('<Number');
      expect(backstopSpy).toHaveBeenCalledWith(SID, 25);
    } finally {
      backstopSpy.mockRestore();
      if (prevConfGate === undefined) delete process.env.GATE_CALL_CONFERENCE_PATH;
      else process.env.GATE_CALL_CONFERENCE_PATH = prevConfGate;
      if (prevFwd === undefined) delete process.env.WAVES_FALLBACK_FORWARD_NUMBERS;
      else process.env.WAVES_FALLBACK_FORWARD_NUMBERS = prevFwd;
    }
  });

  test('placeTransferCall uses dedicated internal line, falls back only on 21210/21212, and never retries 429', async () => {
    process.env.GATE_STAFF_FORWARD_INTERNAL_CALLER_ID = 'true';
    process.env.INTERNAL_ALERT_CALLER_ID = INTERNAL_LINE;
    process.env.CALL_TRANSFER_TO = '+19415550001';
    primeSimpleDb({ firstRow: { to_phone: '+19412972606' } });
    // decide() runs db.transaction — stub transaction to return a clean transfer_placed outcome
    db.transaction = jest.fn(async (fn) => fn(Object.assign((t) => db(t), { raw: db.raw })));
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

    // HTTP 429 must NOT trigger a fallback call.
    const created429 = fakeTwilio();
    mockTw.api.calls.create.mockImplementationOnce(async (p) => {
      created429.push(p);
      throw Object.assign(new Error('Too Many Requests'), { status: 429, code: 20429 });
    });
    const outcome429 = await callHold._test.placeTransferCall(SID, 3);
    expect(outcome429).toBe('failed');
    expect(created429).toHaveLength(1);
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
    primeSimpleDb({ firstRow: null });
    const next = jest.fn();
    process.env.INTERNAL_ALERT_CALLER_ID = INTERNAL_LINE;
    await rejectInternalForwardCallback({ method: 'POST', body: { To: INTERNAL_LINE, CallSid: SID } }, makeRes(), next);
    expect(next).toHaveBeenCalledTimes(1);

    next.mockClear();
    await skipInternalForwardCallbackStatus({ method: 'POST', body: { To: INTERNAL_LINE, Direction: 'inbound', CallSid: SID }, query: {} }, makeRes(), next);
    expect(next).toHaveBeenCalledTimes(1);

    next.mockClear();
    process.env.GATE_STAFF_FORWARD_INTERNAL_CALLER_ID = 'true';
    await rejectInternalForwardCallback({ method: 'POST', body: { To: TWILIO_NUMBERS.mainLine.number, CallSid: SID } }, makeRes(), next);
    expect(next).toHaveBeenCalledTimes(1);

    next.mockClear();
    await skipInternalForwardCallbackStatus({ method: 'POST', body: { To: TWILIO_NUMBERS.mainLine.number, Direction: 'inbound', CallSid: SID }, query: {} }, makeRes(), next);
    expect(next).toHaveBeenCalledTimes(1);
  });

  test('outbound /call-status (or callLogId query) is never skipped', async () => {
    primeSimpleDb({ firstRow: null });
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

  test('persists /voice rejection across restart + gate rollback for both redelivered /voice and delayed /call-status', async () => {
    const { webhookRows } = primeSimpleDb({ firstRow: null });
    process.env.GATE_STAFF_FORWARD_INTERNAL_CALLER_ID = 'true';
    process.env.INTERNAL_ALERT_CALLER_ID = INTERNAL_LINE;
    const voiceRes = makeRes();
    const voiceNext = jest.fn();
    await rejectInternalForwardCallback({ method: 'POST', body: { To: INTERNAL_LINE, From: '+19415550001', Direction: 'inbound', CallSid: SID } }, voiceRes, voiceNext);
    expect(voiceNext).not.toHaveBeenCalled();
    expect(voiceRes.contentType).toBe('text/xml');
    expect(voiceRes.body).toContain('<Say voice="Polly.Joanna-Neural">');
    expect(voiceRes.body).toContain('941-297-5749');
    expect(voiceRes.body).toContain('Waves Admin app');
    expect(voiceRes.body).toContain('<Hangup/>');
    expect(voiceRes.body).not.toContain('<Dial');
    expect(webhookRows.get(SID)).toBe('voice_internal');

    // Simulate server restart (empty in-memory map), gate rollback (gate OFF), AND number rotation.
    rejectedInternalForwardSids.clear();
    delete process.env.GATE_STAFF_FORWARD_INTERNAL_CALLER_ID;
    process.env.INTERNAL_ALERT_CALLER_ID = '+19415550188';

    // Redelivered /voice still rejects instead of ringing staff (even when To is the rotated old internal number).
    const retryVoiceRes = makeRes();
    const retryVoiceNext = jest.fn();
    await rejectInternalForwardCallback({ method: 'POST', body: { To: INTERNAL_LINE, From: '+19415550001', Direction: 'inbound', CallSid: SID } }, retryVoiceRes, retryVoiceNext);
    expect(retryVoiceNext).not.toHaveBeenCalled();
    expect(retryVoiceRes.body).toContain('<Hangup/>');

    // Clear in-memory map again and verify delayed /call-status still skips with 200 (no call_log, no touchpoint).
    rejectedInternalForwardSids.clear();
    const statusRes = makeRes();
    const statusNext = jest.fn();
    await skipInternalForwardCallbackStatus({ method: 'POST', body: { To: INTERNAL_LINE, From: '+19415550001', Direction: 'inbound', CallStatus: 'completed', CallDuration: '5', CallSid: SID }, query: {} }, statusRes, statusNext);
    expect(statusNext).not.toHaveBeenCalled();
    expect(statusRes.statusCode).toBe(200);
    expect(recordTouchpoint).not.toHaveBeenCalled();
  });

  test('concurrent voice claim winning the ledger prevents caching a rejection', async () => {
    const webhookRows = new Map();
    primeSimpleDb({ firstRow: { id: 'existing-row' }, webhookRows });
    // Simulate a concurrent /voice delivery inserting 'voice' between lookup and insert.
    let firstLookup = true;
    const baseImpl = db.getMockImplementation();
    db.mockImplementation((table) => {
      const chain = baseImpl(table);
      if (table === 'inbound_webhook_events') {
        const origFirst = chain.first;
        chain.first = jest.fn(async () => {
          if (firstLookup) {
            firstLookup = false;
            webhookRows.set(SID, 'voice');
            return null;
          }
          return origFirst();
        });
      }
      return chain;
    });
    process.env.GATE_STAFF_FORWARD_INTERNAL_CALLER_ID = 'true';
    process.env.INTERNAL_ALERT_CALLER_ID = INTERNAL_LINE;

    const voiceNext = jest.fn();
    await rejectInternalForwardCallback({ method: 'POST', body: { To: INTERNAL_LINE, Direction: 'inbound', CallSid: SID } }, makeRes(), voiceNext);
    expect(voiceNext).toHaveBeenCalledTimes(1);
    expect(rejectedInternalForwardSids.has(SID)).toBe(false);
  });

  test('gate flipped ON mid-call still settles /call-status for an existing call_log row, and skips if no row exists', async () => {
    process.env.GATE_STAFF_FORWARD_INTERNAL_CALLER_ID = 'true';
    process.env.INTERNAL_ALERT_CALLER_ID = INTERNAL_LINE;

    // Existing row admitted before flip -> let /call-status settle it.
    primeSimpleDb({ firstRow: { id: 'existing-row' } });
    const settleNext = jest.fn();
    await skipInternalForwardCallbackStatus({ method: 'POST', body: { To: INTERNAL_LINE, Direction: 'inbound', CallSid: SID }, query: {} }, makeRes(), settleNext);
    expect(settleNext).toHaveBeenCalledTimes(1);

    // Persisted 'voice' admission before flip also lets redelivered /voice pass through.
    primeSimpleDb({ firstRow: { id: 'existing-row' }, webhookRows: new Map([[SID, 'voice']]) });
    const admittedVoiceNext = jest.fn();
    await rejectInternalForwardCallback({ method: 'POST', body: { To: INTERNAL_LINE, Direction: 'inbound', CallSid: SID } }, makeRes(), admittedVoiceNext);
    expect(admittedVoiceNext).toHaveBeenCalledTimes(1);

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
