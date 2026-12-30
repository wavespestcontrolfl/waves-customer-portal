/**
 * Production GPT-Live Marin engine (PR A — GATE_VOICE_GPT_LIVE_PRODUCTION):
 * verifies gate default-dark behavior, token audience isolation, production
 * LiveBrain lifecycle (full tools, handoffs, real _recordTurn spoken+tool sync,
 * _ending timeout stop, convo.end()), and production LiveBridge ordering
 * (pre-warmed caller lookup, zero "test line" copy, commit summary + handoff
 * strictly before twilio.close(), post-greeting disconnect failover,
 * brain_finalize_pending tracking, and owner/generation fencing).
 */
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../models/db', () => jest.fn());

const { EventEmitter } = require('events');
const featureGates = require('../config/feature-gates');
const protocol = require('../services/voice-agent/relay-protocol');
const { RelayConversation } = require('../services/voice-agent/relay-conversation');
const { buildTranscriptText } = require('../services/voice-agent/relay-transcript');
const { LiveBrain, PROD_TIMEOUT_REPLY, TIMEOUT_REPLY } = require('../services/voice-agent/live-brain');
const bridgeMod = require('../services/voice-agent/live-bridge');

const {
  runLiveBridge,
  buildLiveInstructions,
  buildSessionStart,
  PRODUCTION_LIVE_LIMITS,
  PROD_DELEGATION_REPLY,
  TRIAL_LIMITS,
  TOOLS_LIMITS,
} = bridgeMod;

const CALL_SID = 'CA-prod-live-1';
const STREAM_SID = 'MZ-prod-live-1';
const SECRET = 'test-relay-ws-secret-32-chars-minimum';

class FakeSocket extends EventEmitter {
  constructor({ onSend } = {}) {
    super();
    this.readyState = 1;
    this.sent = [];
    this.onSend = onSend;
    this.close = jest.fn(() => { this.readyState = 3; });
    this.terminate = jest.fn(() => { this.readyState = 3; });
  }

  send(raw) {
    const msg = JSON.parse(raw);
    this.sent.push(msg);
    if (this.onSend) this.onSend(msg, this);
  }

  receive(obj) { this.emit('message', Buffer.from(JSON.stringify(obj))); }
}

const flush = async () => { for (let i = 0; i < 8; i += 1) await new Promise((r) => setImmediate(r)); };
const waitFor = async (cond, ms = 5000) => {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await pass(5);
  await flush();
};
// Lets `ms` go by. In the handoff tests the clock only moves here: with a real one, a slow machine let the bridge's own
// timers (120 ms and up) fire while the test was still between two of its steps.
let clockStopped = false;
const pass = async (ms) => {
  if (!clockStopped) { await new Promise((r) => setTimeout(r, ms)); return; }
  await flush();
  await jest.advanceTimersByTimeAsync(ms);
  await flush();
};
const stopClock = () => {
  clockStopped = true;
  jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
};
afterEach(() => { clockStopped = false; jest.useRealTimers(); });
const b64 = (bytes) => Buffer.alloc(bytes, 0x00).toString('base64');

function fakeDbForBrain(row) {
  const first = jest.fn().mockResolvedValue(row);
  const where = jest.fn(() => ({ first }));
  const db = jest.fn(() => ({ where }));
  return { db, where, first };
}

function fakeProdConvo(args, script) {
  const convo = {
    args,
    sandbox: args.sandbox === true,
    ended: false,
    _ending: false,
    leadCaptured: false,
    _bookingRequested: false,
    _reserviceFiled: false,
    _transcript: [],
    _userTurns: [],
    _turnStats: [],
    // Bind the REAL RelayConversation._recordTurn so tests fail if the method changes.
    _recordTurn: RelayConversation.prototype._recordTurn,
    send: args.send,
    endSession: args.endSession,
    interrupt: jest.fn(),
    end: jest.fn(async () => { convo.ended = true; }),
    handlePrompt: jest.fn(async (text) => {
      if (script) return script(convo, text);
      convo._recordTurn('caller', text);
      convo._recordTurn('tool', 'get_account_info');
      convo._recordTurn('agent', 'Draft brain reply before Marin paraphrase.');
      convo.send('Your next visit is Tuesday at 9 AM.', true);
      return undefined;
    }),
  };
  return convo;
}

describe('GATE_VOICE_GPT_LIVE_PRODUCTION feature gate', () => {
  const orig = process.env.GATE_VOICE_GPT_LIVE_PRODUCTION;
  afterEach(() => {
    if (orig === undefined) delete process.env.GATE_VOICE_GPT_LIVE_PRODUCTION;
    else process.env.GATE_VOICE_GPT_LIVE_PRODUCTION = orig;
  });

  test('is dark by default and strict === "true"', () => {
    delete process.env.GATE_VOICE_GPT_LIVE_PRODUCTION;
    expect(featureGates.voiceGptLiveProductionLive()).toBe(false);
    for (const val of ['', 'false', '1', 'TRUE', 'yes', ' true ']) {
      process.env.GATE_VOICE_GPT_LIVE_PRODUCTION = val;
      expect(featureGates.voiceGptLiveProductionLive()).toBe(false);
    }
    process.env.GATE_VOICE_GPT_LIVE_PRODUCTION = 'true';
    expect(featureGates.voiceGptLiveProductionLive()).toBe(true);
  });
});

describe('relay-protocol production GPT-Live token isolation and metadata', () => {
  test('LIVE_PROD_TOKEN_AUDIENCE is isolated from sandbox and relay tokens', () => {
    const now = 1_764_380_000_000;
    const prodTok = protocol.mintCallToken(CALL_SID, { secret: SECRET, now, audience: protocol.LIVE_PROD_TOKEN_AUDIENCE });
    const sandboxTok = protocol.mintCallToken(CALL_SID, { secret: SECRET, now, audience: protocol.LIVE_TOKEN_AUDIENCE });
    const relayTok = protocol.mintCallToken(CALL_SID, { secret: SECRET, now });

    expect(protocol.LIVE_PROD_TOKEN_AUDIENCE).toBe('voice-live-prod');
    expect(protocol.LIVE_COMPLETE_ACTION).toBe('/api/webhooks/twilio/live-complete');

    expect(protocol.verifyCallToken(prodTok, CALL_SID, { secret: SECRET, now, audience: protocol.LIVE_PROD_TOKEN_AUDIENCE })).toBe(true);
    expect(protocol.verifyCallToken(prodTok, CALL_SID, { secret: SECRET, now, audience: protocol.LIVE_TOKEN_AUDIENCE })).toBe(false);
    expect(protocol.verifyCallToken(prodTok, CALL_SID, { secret: SECRET, now })).toBe(false);

    expect(protocol.verifyCallToken(sandboxTok, CALL_SID, { secret: SECRET, now, audience: protocol.LIVE_PROD_TOKEN_AUDIENCE })).toBe(false);
    expect(protocol.verifyCallToken(relayTok, CALL_SID, { secret: SECRET, now, audience: protocol.LIVE_PROD_TOKEN_AUDIENCE })).toBe(false);
  });

  test('parseCallTokenMeta extracts expSec, expMs, and 16-hex nonce or returns null', () => {
    const now = 1_764_380_000_000;
    const tok = protocol.mintCallToken(CALL_SID, { secret: SECRET, now, audience: protocol.LIVE_PROD_TOKEN_AUDIENCE });
    const meta = protocol.parseCallTokenMeta(tok);
    expect(meta).toMatchObject({
      expSec: Math.floor((now + protocol.CALL_TOKEN_TTL_MS) / 1000),
      expMs: Math.floor((now + protocol.CALL_TOKEN_TTL_MS) / 1000) * 1000,
    });
    expect(meta.nonce).toMatch(/^[0-9a-f]{16}$/);
    expect(protocol.parseCallTokenMeta('bad')).toBeNull();
    expect(protocol.parseCallTokenMeta('v2.123.0123456789abcdef.abcd')).toBeNull();
    expect(protocol.parseCallTokenMeta('v1.123.not-hex.abcd')).toBeNull();
  });
});

describe('LiveBrain production mode', () => {
  test.each([
    ['sandbox row', { source: protocol.VOICE_RELAY_SANDBOX_SOURCE, from_phone: '+19415550100', to_phone: '+19412412993' }],
    ['tech voice row', { source: protocol.TECH_VOICE_SOURCE, from_phone: '+19415550100', to_phone: '+19412412999' }],
    ['missing row', undefined],
  ])('refuses %s in production mode and builds nothing', async (_label, row) => {
    const made = jest.fn();
    await expect(LiveBrain.open({
      callSid: CALL_SID,
      db: fakeDbForBrain(row).db,
      make: made,
      mode: 'production',
    })).rejects.toThrow('live_brain_not_production');
    expect(made).not.toHaveBeenCalled();
  });

  test('refuses a sandbox-flagged conversation in production mode', async () => {
    const row = { source: 'twilio_inbound', from_phone: '+19415550100', to_phone: '+19412975749', metadata: {} };
    await expect(LiveBrain.open({
      callSid: CALL_SID,
      db: fakeDbForBrain(row).db,
      mode: 'production',
      make: () => ({ sandbox: true, interrupt: jest.fn(), handlePrompt: jest.fn() }),
    })).rejects.toThrow('live_brain_not_production');
  });

  test('syncSpokenTurns uses real _recordTurn, keeps all spoken turns before+after delegation, and preserves [tool] events', async () => {
    let clock = 1000;
    const row = {
      source: 'twilio_inbound',
      from_phone: '+19415550100',
      to_phone: '+19412975749',
      metadata: { caller_language: 'es-US' },
    };
    const onHandoff = jest.fn();
    let convo;
    const brain = await LiveBrain.open({
      callSid: CALL_SID,
      db: fakeDbForBrain(row).db,
      mode: 'production',
      sessionKey: 'nonce1234567890ab',
      sessionGeneration: 1764380300000,
      onHandoff,
      now: () => clock,
      make: (args) => { convo = fakeProdConvo(args); return convo; },
    });

    expect(convo.args).toMatchObject({
      callSid: CALL_SID,
      sessionKey: 'nonce1234567890ab',
      sessionGeneration: 1764380300000,
      callTokenVerified: true,
      from: '+19415550100',
      to: '+19412975749',
      language: 'es-US',
      sandbox: false,
      practiceLine: false,
    });

    // Run a delegation that records a tool event + un-paraphrased draft reply at t=1500
    clock = 1500;
    await brain.ask('When is my next service?');

    // Sync actual spoken bridge turns (direct turn before, paraphrased answer, correction after)
    brain.syncSpokenTurns([
      { role: 'caller', text: 'When is my next service?', at: 1200 },
      { role: 'agent', text: 'You are on the schedule for Tuesday morning at 9.', at: 1700 },
      { role: 'caller', text: 'Actually make sure they check the garage too.', at: 2000 },
      { role: 'agent', text: 'Got it, I noted that for you.', at: 2200 },
    ]);

    const rendered = buildTranscriptText(convo._transcript);
    expect(rendered).toBe([
      'Caller: When is my next service?',
      '[tool] get_account_info',
      'Agent: You are on the schedule for Tuesday morning at 9.',
      'Caller: Actually make sure they check the garage too.',
      'Agent: Got it, I noted that for you.',
    ].join('\n'));
    expect(rendered).not.toContain('Draft brain reply');
    expect(convo._userTurns).toEqual([
      'When is my next service?',
      'Actually make sure they check the garage too.',
    ]);

    // Handoff accepted in production
    expect(convo.endSession({ reason: 'transfer', captured: true })).toBe(true);
    expect(onHandoff).toHaveBeenCalledWith(expect.objectContaining({
      reason: 'transfer',
      owner: 'nonce1234567890ab',
      captured: true,
    }));
    expect(brain.hasCompletedOutcome()).toBe(true);

    await brain.end('handoff_transfer');
    expect(convo.end).toHaveBeenCalledWith('handoff_transfer');
  });

  test('production hard timeout sets convo._ending (stopping subsequent write tools) while keeping convo.end() working', async () => {
    const row = { source: 'twilio_inbound', from_phone: '+19415550100', to_phone: '+19412975749', metadata: {} };
    let convo;
    const brain = await LiveBrain.open({
      callSid: CALL_SID,
      db: fakeDbForBrain(row).db,
      mode: 'production',
      softMs: 5,
      deadlineMs: 25,
      make: (args) => { convo = fakeProdConvo(args, () => new Promise(() => {})); return convo; },
    });

    const reply = await brain.ask('Can you check my invoice?');
    expect(reply).toBe(PROD_TIMEOUT_REPLY);
    expect(reply).not.toBe(TIMEOUT_REPLY);
    expect(convo.interrupt).toHaveBeenCalledTimes(1);
    expect(convo._ending).toBe(true); // stops any subsequent tool call or model round
    expect(convo.ended).toBe(false); // convo.end() still runs cleanly on close

    // Verify RelayConversation._runToolUseRound honors _ending in block mode (roundSignal=null)
    const executeSpy = jest.fn();
    const realLike = Object.create(RelayConversation.prototype);
    realLike._ending = true;
    realLike.ended = false;
    realLike.messages = [];
    realLike._appendDeliveryNote = (x) => x;
    realLike._executeToolBounded = executeSpy;
    const msg = { content: [{ type: 'tool_use', id: 'tu1', name: 'request_booking', input: {} }] };
    const { done } = await realLike._runToolUseRound(msg, {}, { toolMs: 0, toolCount: 0, tools: [] }, null);
    expect(done).toBe(true);
    expect(executeSpy).not.toHaveBeenCalled();

    await brain.end('twilio_stop');
    expect(convo.end).toHaveBeenCalledWith('twilio_stop');
  });

  test('sandbox mode never syncs spoken turns', async () => {
    const row = { source: protocol.VOICE_RELAY_SANDBOX_SOURCE, from_phone: '+19415550100', to_phone: '+19412412993' };
    let convo;
    const brain = await LiveBrain.open({
      callSid: CALL_SID,
      db: fakeDbForBrain(row).db,
      make: (args) => { convo = fakeProdConvo(args); return convo; },
    });
    brain.syncSpokenTurns([{ role: 'caller', text: 'never store in sandbox', at: 100 }]);
    expect(convo._transcript).toEqual([]);
  });
});

describe('LiveBridge production mode', () => {
  function setupProd({ brainImpl, deps = {}, language = null, closeReply = true } = {}) {
    const order = [];
    let clock = 2_000_000;
    const twilio = new FakeSocket();
    twilio.close = jest.fn(() => { order.push('twilio.close'); twilio.readyState = 3; });
    const openai = new FakeSocket({
      onSend: (msg, self) => {
        if (closeReply && msg.type === 'session.close') {
          setImmediate(() => self.receive({ type: 'session.closed', reason: 'close_requested', session: {}, usage: { seconds: 30 } }));
        }
      },
    });
    const whereRawCalls = [];
    const update = jest.fn(async () => { order.push('call_log.update'); return 1; });
    const callLogQuery = {
      whereRaw: jest.fn((sql, bindings) => { whereRawCalls.push({ sql, bindings }); return callLogQuery; }),
      update,
    };
    const where = jest.fn(() => callLogQuery);
    const ledgerUpdate = jest.fn(async () => { order.push('ledger.update'); return 1; });
    const ledgerWhere = jest.fn(() => ({ update: ledgerUpdate }));
    const db = jest.fn((table) => (table === 'voice_gpt_live_ledger' ? { where: ledgerWhere } : { where }));
    db.raw = jest.fn((sql, bindings) => ({ sql, bindings }));

    let capturedBrainArgs = null;
    const defaultBrain = {
      ask: jest.fn(async () => 'Sure, let me get the office on the line for you.'),
      syncSpokenTurns: jest.fn(() => { order.push('brain.syncSpokenTurns'); }),
      hasCompletedOutcome: jest.fn(() => false),
      end: jest.fn(async () => { order.push('brain.end'); }),
      softTimeouts: 0,
      hardTimeouts: 0,
      lastRan: true,
      lastUsage: { rounds: 1 },
    };
    const brainFactory = jest.fn(async (args) => {
      capturedBrainArgs = args;
      order.push('brain.open');
      return brainImpl ? brainImpl(args, order) : defaultBrain;
    });

    const bridge = runLiveBridge(twilio, {
      callSid: CALL_SID,
      voice: 'marin',
      cell: 'prod',
      mode: 'production',
      sessionKey: '0123456789abcdef',
      sessionGeneration: 1764380300000,
      language,
    }, {
      openaiFactory: jest.fn(() => openai),
      now: () => clock,
      admit: jest.fn(async () => true),
      buildInstructions: jest.fn(() => 'PROD_INSTRUCTIONS'),
      greeting: jest.fn((lang) => (lang === 'es-US' ? 'Waves, habla Jennifer.' : 'Waves Pest Control, this is Jennifer. How can I help?')),
      db: () => db,
      toolsOn: () => false, // production must ignore sandbox tools gate
      brainFactory,
      transcriptQuietMs: 0,
      handoffWaitMs: 10,
      brainCloseWaitMs: 100,
      apiKey: () => 'sk-prod-test',
      ...deps,
    });

    return {
      order, twilio, openai, bridge, db, update, ledgerUpdate, whereRawCalls, brainFactory, defaultBrain,
      advance: (ms) => { clock += ms; },
      getBrainArgs: () => capturedBrainArgs,
      startTwilio: async () => {
        twilio.emit('message', JSON.stringify({ event: 'start', start: { callSid: CALL_SID, streamSid: STREAM_SID } }));
        await flush();
      },
      ready: async () => {
        twilio.emit('message', JSON.stringify({ event: 'start', start: { callSid: CALL_SID, streamSid: STREAM_SID } }));
        await flush();
        openai.emit('open');
        openai.receive({ type: 'session.started', session: { id: 's-prod' } });
        await flush();
      },
      finalized: async () => {
        await waitFor(() => Boolean(bridge._finalizing));
        await bridge._finalizing;
      },
    };
  }

  test('buildLiveInstructions in production uses PRODUCTION_LIVE_LIMITS and never mentions test/practice line', () => {
    const prod = buildLiveInstructions({ mode: 'production' });
    expect(prod).toContain(PRODUCTION_LIVE_LIMITS);
    expect(prod).not.toContain(TRIAL_LIMITS);
    expect(prod).not.toContain(TOOLS_LIMITS);
    expect(prod).not.toMatch(/test line|practice line/i);
  });

  test('buildSessionStart switches developer greeting prompt language for Spanish', () => {
    const es = buildSessionStart({ instructions: 'I', voice: 'marin', greeting: 'Hola', language: 'es-US' });
    expect(es.session.input[0].content[0].text).toBe('Greet the caller now in Spanish. Say exactly: "Hola" Then pause and listen.');
    const en = buildSessionStart({ instructions: 'I', voice: 'marin', greeting: 'Hello' });
    expect(en.session.input[0].content[0].text).toBe('Greet the caller now in English. Say exactly: "Hello" Then pause and listen.');
  });

  test('pre-warms production brain on Twilio start (before session.started) and forces tools on', async () => {
    const t = setupProd({ language: 'es-US' });
    expect(t.bridge.tools).toBe(true);
    await t.startTwilio();
    expect(t.brainFactory).toHaveBeenCalledTimes(1);
    expect(t.getBrainArgs()).toMatchObject({
      callSid: CALL_SID,
      mode: 'production',
      sessionKey: '0123456789abcdef',
      sessionGeneration: 1764380300000,
      language: 'es-US',
    });
    expect(typeof t.getBrainArgs().onHandoff).toBe('function');
  });

  test('transfer handoff speaks reply, applies owner/generation closeFenceSql, and commits BEFORE twilio.close()', async () => {
    const t = setupProd({
      brainImpl: (args, order) => ({
        ask: jest.fn(async () => {
          args.onHandoff({ reason: 'transfer', owner: args.sessionKey, captured: false, at: '2026-11-29T05:00:00.000Z' });
          return 'Let me transfer you to the office right now.';
        }),
        syncSpokenTurns: jest.fn(() => { order.push('brain.syncSpokenTurns'); }),
        hasCompletedOutcome: jest.fn(() => true),
        end: jest.fn(async () => { order.push('brain.end'); }),
        softTimeouts: 0,
        hardTimeouts: 0,
        lastRan: true,
        lastUsage: { rounds: 2 },
      }),
    });
    await t.ready();
    t.openai.receive({ type: 'session.output_audio.delta', delta: b64(160) });
    t.openai.receive({ type: 'session.input_transcript.delta', delta: 'Can I talk to someone in the office?', start_ms: 100, end_ms: 900 });
    t.openai.receive({ type: 'session.delegation.created', delegation: { id: 'd-xfer', target: 'client' }, offset_ms: 950 });

    await t.finalized();

    expect(t.openai.sent).toContainEqual({
      type: 'session.commentary.append',
      delegation_id: 'd-xfer',
      content: 'Let me transfer you to the office right now.',
    });
    // Strict ordering: brain.end -> call_log.update -> twilio.close()
    expect(t.order.indexOf('brain.end')).toBeGreaterThan(-1);
    expect(t.order.indexOf('call_log.update')).toBeGreaterThan(t.order.indexOf('brain.end'));
    expect(t.order.indexOf('twilio.close')).toBeGreaterThan(t.order.indexOf('call_log.update'));

    // Owner + generation fence applied on production call_log update
    expect(t.whereRawCalls).toEqual([
      { sql: "COALESCE((metadata->>'relay_reconnect_ms')::bigint, 0) <= ?", bindings: [1764380300000] },
      { sql: "((metadata->>'relay_session_claim_owner') IS NULL OR (metadata->>'relay_session_claim_owner') = ?)", bindings: ['0123456789abcdef'] },
    ]);

    const [rawSql, rawBindings] = t.db.raw.mock.calls[0];
    expect(rawSql).toContain('{gpt_live_handoff}');
    expect(JSON.parse(rawBindings[0])).toMatchObject({
      mode: 'production',
      failed: false,
      brain_finalized: true,
      handoff_reason: 'transfer',
      close_reason: 'handoff_transfer',
    });
    expect(JSON.parse(rawBindings[1])).toMatchObject({ reason: 'transfer', owner: '0123456789abcdef' });
  });

  test('superseded session never overwrites call_log gpt_live or gpt_live_handoff metadata', async () => {
    const t = setupProd({
      brainImpl: (args, order) => ({
        ask: jest.fn(async () => {
          args.onHandoff({ reason: 'superseded', owner: args.sessionKey, captured: false, at: '2026-11-29T05:00:00.000Z' });
          return '';
        }),
        syncSpokenTurns: jest.fn(),
        hasCompletedOutcome: jest.fn(() => false),
        end: jest.fn(async () => { order.push('brain.end'); }),
        softTimeouts: 0,
        hardTimeouts: 0,
        lastRan: true,
        lastUsage: { rounds: 0 },
      }),
    });
    await t.ready();
    t.openai.receive({ type: 'session.input_transcript.delta', delta: 'Hello?', start_ms: 100, end_ms: 400 });
    t.openai.receive({ type: 'session.delegation.created', delegation: { id: 'd-sup', target: 'client' }, offset_ms: 450 });
    await t.finalized();

    expect(t.update).not.toHaveBeenCalled();
    expect(t.ledgerUpdate).toHaveBeenCalledTimes(1);
    expect(t.twilio.close).toHaveBeenCalledTimes(1);
  });

  test('provider disconnect right AFTER greeting (no completed outcome/handoff) marks failed=true for voicemail fallback', async () => {
    const t = setupProd({ closeReply: false });
    await t.ready();
    t.openai.receive({ type: 'session.output_audio.delta', delta: b64(160) }); // greeting played (voiceSeen=true)
    t.openai.emit('close'); // OpenAI drops immediately after greeting
    await t.finalized();

    const summary = JSON.parse(t.db.raw.mock.calls[0][1][0]);
    expect(summary).toMatchObject({
      mode: 'production',
      failed: true,
      failed_reason: 'openai_closed',
    });
  });

  test('capture floor setting leadCaptured during endBrain() never masks an unhandled provider disconnect', async () => {
    let capturedDuringFloor = false;
    const t = setupProd({
      closeReply: false,
      brainImpl: () => ({
        ask: jest.fn(async () => 'Ok'),
        syncSpokenTurns: jest.fn(),
        hasCompletedOutcome: jest.fn(() => capturedDuringFloor),
        end: jest.fn(async () => { capturedDuringFloor = true; }), // simulates _runCaptureFloor setting leadCaptured=true
        softTimeouts: 0,
        hardTimeouts: 0,
      }),
    });
    await t.ready();
    t.openai.receive({ type: 'session.output_audio.delta', delta: b64(160) });
    t.openai.emit('close');
    await t.finalized();

    const summary = JSON.parse(t.db.raw.mock.calls[0][1][0]);
    expect(summary).toMatchObject({
      mode: 'production',
      failed: true,
      failed_reason: 'openai_closed',
    });
  });

  test('stalled summary DB update still closes Twilio stream within summaryWriteWaitMs', async () => {
    const stalledUpdate = jest.fn(() => new Promise(() => {}));
    const stalledWhere = jest.fn(() => ({
      whereRaw: jest.fn().mockReturnThis(),
      update: stalledUpdate,
    }));
    const stalledDb = jest.fn(() => ({ where: stalledWhere }));
    stalledDb.raw = jest.fn((sql, bindings) => ({ sql, bindings }));

    const t = setupProd({
      deps: { db: () => stalledDb, summaryWriteWaitMs: 25 },
    });
    await t.ready();
    t.twilio.emit('message', JSON.stringify({ event: 'stop' }));
    await t.finalized();

    expect(stalledUpdate).toHaveBeenCalled();
    expect(t.twilio.close).toHaveBeenCalledTimes(1);
  });

  test('provider disconnect AFTER a completed outcome does NOT mark failed=true', async () => {
    const t = setupProd({
      closeReply: false,
      brainImpl: () => ({
        ask: jest.fn(async () => 'Booked!'),
        syncSpokenTurns: jest.fn(),
        hasCompletedOutcome: jest.fn(() => true),
        end: jest.fn(async () => {}),
        softTimeouts: 0,
        hardTimeouts: 0,
      }),
    });
    await t.ready();
    t.openai.receive({ type: 'session.output_audio.delta', delta: b64(160) });
    t.openai.emit('close');
    await t.finalized();

    const summary = JSON.parse(t.db.raw.mock.calls[0][1][0]);
    expect(summary).toMatchObject({
      mode: 'production',
      failed: false,
      close_reason: 'openai_closed',
    });
  });

  test('stalled convo.end() past brainCloseWaitMs records explicit brain_finalize_pending=true before twilio.close()', async () => {
    const t = setupProd({
      deps: { brainCloseWaitMs: 20 },
      brainImpl: () => ({
        ask: jest.fn(async () => 'Checking...'),
        syncSpokenTurns: jest.fn(),
        hasCompletedOutcome: jest.fn(() => false),
        end: jest.fn(() => new Promise(() => {})), // stalls past brainCloseWaitMs
        softTimeouts: 0,
        hardTimeouts: 0,
      }),
    });
    await t.ready();
    t.twilio.emit('message', JSON.stringify({ event: 'stop' }));
    await t.finalized();

    const summary = JSON.parse(t.db.raw.mock.calls[0][1][0]);
    expect(summary).toMatchObject({
      mode: 'production',
      brain_finalized: false,
      brain_finalize_pending: true,
    });
    expect(t.order.indexOf('call_log.update')).toBeLessThan(t.order.indexOf('twilio.close'));
  });

  test('OpenAI setup rejection commits failed=true BEFORE twilio.close()', async () => {
    const t = setupProd();
    await t.startTwilio();
    t.openai.emit('open');
    t.openai.receive({ type: 'error', error: { code: 'server_error', type: 'server_error' } });
    await t.finalized();

    expect(t.order.indexOf('call_log.update')).toBeGreaterThan(-1);
    expect(t.order.indexOf('twilio.close')).toBeGreaterThan(t.order.indexOf('call_log.update'));
    expect(JSON.parse(t.db.raw.mock.calls[0][1][0])).toMatchObject({
      mode: 'production',
      failed: true,
      failed_reason: 'setup_rejected',
    });
  });

  test('caller hangup before session.started does not mark failed=true', async () => {
    const t = setupProd();
    await t.startTwilio();
    t.twilio.emit('message', JSON.stringify({ event: 'stop' }));
    await t.finalized();

    expect(JSON.parse(t.db.raw.mock.calls[0][1][0])).toMatchObject({
      mode: 'production',
      failed: false,
      close_reason: 'twilio_stop',
    });
  });

  test('production fallback never says "test line" when brain fails', async () => {
    const t = setupProd({
      brainImpl: () => ({
        ask: jest.fn(async () => { throw new Error('boom'); }),
        syncSpokenTurns: jest.fn(),
        hasCompletedOutcome: jest.fn(() => false),
        end: jest.fn(async () => {}),
        softTimeouts: 0,
        hardTimeouts: 0,
      }),
    });
    await t.ready();
    t.openai.receive({ type: 'session.input_transcript.delta', delta: 'When is my service?', start_ms: 100, end_ms: 500 });
    t.openai.receive({ type: 'session.delegation.created', delegation: { id: 'd-fail', target: 'client' }, offset_ms: 550 });
    await waitFor(() => t.openai.sent.some((m) => m.type === 'session.commentary.append'));

    const reply = t.openai.sent.find((m) => m.type === 'session.commentary.append');
    expect(reply.content).toBe(PROD_DELEGATION_REPLY);
    expect(reply.content).not.toMatch(/test line|practice line/i);
  });

  test('syncs spoken caller and agent turns with timestamps into brain.syncSpokenTurns before brain.end on close', async () => {
    const t = setupProd();
    await t.ready();
    t.openai.receive({ type: 'session.output_audio.delta', delta: b64(160) });
    t.advance(100);
    t.openai.receive({ type: 'session.input_transcript.delta', delta: 'Hi, do you treat', start_ms: 100, end_ms: 400 });
    t.openai.receive({ type: 'session.input_transcript.delta', delta: ' Lakewood Ranch?', start_ms: 400, end_ms: 700 });
    t.advance(500);
    t.openai.receive({ type: 'session.output_transcript.delta', delta: 'Yes, we service Lakewood Ranch!', start_ms: 900, end_ms: 1600 });
    t.twilio.emit('message', JSON.stringify({ event: 'stop' }));
    await t.finalized();

    expect(t.defaultBrain.syncSpokenTurns).toHaveBeenCalledWith([
      { role: 'caller', text: 'Hi, do you treat Lakewood Ranch?', at: 2_000_100 },
      { role: 'agent', text: 'Yes, we service Lakewood Ranch!', at: 2_000_600 },
    ]);
    expect(t.order.indexOf('brain.syncSpokenTurns')).toBeLessThan(t.order.indexOf('brain.end'));
  });

  test('playback-aware handoff waits for farewell audio and Twilio mark ack instead of cutting off mid-sentence', async () => {
    stopClock();
    const silence600ms = Buffer.alloc(4800, 0xff).toString('base64');
    const t = setupProd({
      deps: {
        handoffStartWaitMs: 120,
        handoffPostPlaybackMs: 40,
        handoffSpeechSilenceMs: 120,
        handoffMaxWaitMs: 2000,
      },
      brainImpl: (args, order) => ({
        ask: jest.fn(async () => {
          args.onHandoff({ reason: 'agent_complete', owner: args.sessionKey, captured: true, at: '2026-12-02T15:50:00.000Z' });
          return 'I have flagged this as urgent and a Waves team member will call you right back.';
        }),
        syncSpokenTurns: jest.fn(() => { order.push('brain.syncSpokenTurns'); }),
        hasCompletedOutcome: jest.fn(() => true),
        end: jest.fn(async () => { order.push('brain.end'); }),
        softTimeouts: 0,
        hardTimeouts: 0,
        lastRan: true,
        lastUsage: { rounds: 1 },
      }),
    });
    await t.ready();
    // Greeting chunk + Twilio mark ack so sawTwilioMark is true
    t.openai.receive({ type: 'session.output_audio.delta', delta: b64(800) });
    const greetingMark = t.twilio.sent.find((m) => m.event === 'mark');
    expect(greetingMark).toBeTruthy();
    t.twilio.emit('message', JSON.stringify({ event: 'mark', mark: { name: greetingMark.mark.name } }));
    t.advance(1000);
    t.openai.receive({ type: 'session.input_transcript.delta', delta: 'Yes, please have someone call me.', start_ms: 900, end_ms: 1500 });
    t.openai.receive({ type: 'session.delegation.created', delegation: { id: 'd-bye', target: 'client' }, offset_ms: 1550 });
    await waitFor(() => t.openai.sent.some((m) => m.type === 'session.commentary.append'));

    // Farewell audio starts after 40ms and streams across 3 chunks past the 120ms start-wait
    await pass(40);
    t.advance(40);
    t.openai.receive({ type: 'session.output_audio.delta', delta: b64(800) });
    await pass(60);
    t.advance(60);
    t.openai.receive({ type: 'session.output_audio.delta', delta: b64(800) });
    await pass(60);
    t.advance(60);
    t.openai.receive({ type: 'session.output_audio.delta', delta: b64(800) });
    await flush();
    // Past the initial 120ms start-wait, bridge MUST still be open while Marin is speaking!
    expect(t.bridge._finalizing).toBeNull();

    // OpenAI finishes speaking (600ms digital silence), but Twilio has not echoed the last mark yet
    t.advance(100);
    t.openai.receive({ type: 'session.output_audio.delta', delta: silence600ms });
    await pass(50);
    expect(t.bridge._finalizing).toBeNull();

    // Twilio echoes all pending farewell marks -> closes cleanly after handoffPostPlaybackMs
    const farewellMarks = t.twilio.sent.filter((m) => m.event === 'mark' && m.mark.name !== greetingMark.mark.name);
    expect(farewellMarks.length).toBeGreaterThanOrEqual(3);
    for (const m of farewellMarks) {
      t.twilio.emit('message', JSON.stringify({ event: 'mark', mark: { name: m.mark.name } }));
    }
    await t.finalized();
    expect(t.twilio.close).toHaveBeenCalledTimes(1);
    const summary = JSON.parse(t.db.raw.mock.calls[0][1][0]);
    expect(summary).toMatchObject({ mode: 'production', failed: false, close_reason: 'handoff_agent_complete', handoff_reason: 'agent_complete' });
  });

  test('prior holding line finishing after commentary.append does not trigger early close before the real farewell plays', async () => {
    stopClock();
    const silence600ms = Buffer.alloc(4800, 0xff).toString('base64');
    const t = setupProd({
      deps: {
        handoffStartWaitMs: 300,
        handoffPostPlaybackMs: 40,
        handoffSpeechSilenceMs: 100,
        handoffMaxWaitMs: 2000,
      },
      brainImpl: (args) => ({
        ask: jest.fn(async () => {
          args.onHandoff({ reason: 'agent_complete', owner: args.sessionKey, captured: true, at: '2026-12-02T15:50:00.000Z' });
          return 'All set, someone will call you back shortly.';
        }),
        syncSpokenTurns: jest.fn(),
        hasCompletedOutcome: jest.fn(() => true),
        end: jest.fn(async () => {}),
        softTimeouts: 1,
        hardTimeouts: 0,
        lastRan: true,
        lastUsage: { rounds: 1 },
      }),
    });
    await t.ready();
    // Simulate Marin actively speaking a holding line right when commentary.append lands
    t.openai.receive({ type: 'session.output_audio.delta', delta: b64(800) });
    t.advance(50);
    t.openai.receive({ type: 'session.input_transcript.delta', delta: 'My number is 555-0199.', start_ms: 100, end_ms: 400 });
    t.openai.receive({ type: 'session.delegation.created', delegation: { id: 'd-hold', target: 'client' }, offset_ms: 450 });
    await waitFor(() => t.openai.sent.some((m) => m.type === 'session.commentary.append'));

    // Tail of the holding line arrives + 600ms silence BEFORE the farewell starts
    t.advance(50);
    t.openai.receive({ type: 'session.output_audio.delta', delta: b64(400) });
    t.advance(50);
    t.openai.receive({ type: 'session.output_audio.delta', delta: silence600ms });
    await pass(80);
    // Must still be waiting for the real farewell (replySeq > baseReplySeq), NOT closed on holding-line silence!
    expect(t.bridge._finalizing).toBeNull();

    // Real farewell begins (new replySeq), streams, then ends with 600ms silence
    t.advance(50);
    t.openai.receive({ type: 'session.output_audio.delta', delta: b64(800) });
    await pass(50);
    expect(t.bridge._finalizing).toBeNull();
    t.advance(100);
    t.openai.receive({ type: 'session.output_audio.delta', delta: silence600ms });
    await t.finalized();
    expect(t.twilio.close).toHaveBeenCalledTimes(1);
  });

  test('handoffMaxWaitMs hard safety ceiling closes a continuous/stalled farewell stream', async () => {
    stopClock();
    const t = setupProd({
      deps: {
        handoffStartWaitMs: 100,
        handoffPostPlaybackMs: 40,
        handoffSpeechSilenceMs: 120,
        handoffMaxWaitMs: 250,
      },
      brainImpl: (args) => ({
        ask: jest.fn(async () => {
          args.onHandoff({ reason: 'transfer', owner: args.sessionKey, captured: false, at: '2026-12-02T15:50:00.000Z' });
          return 'Transferring you now.';
        }),
        syncSpokenTurns: jest.fn(),
        hasCompletedOutcome: jest.fn(() => true),
        end: jest.fn(async () => {}),
        softTimeouts: 0,
        hardTimeouts: 0,
        lastRan: true,
        lastUsage: { rounds: 1 },
      }),
    });
    await t.ready();
    t.openai.receive({ type: 'session.input_transcript.delta', delta: 'Transfer me please.', start_ms: 100, end_ms: 400 });
    t.openai.receive({ type: 'session.delegation.created', delegation: { id: 'd-cap', target: 'client' }, offset_ms: 450 });
    await waitFor(() => t.openai.sent.some((m) => m.type === 'session.commentary.append'));

    // Keep feeding voiced chunks every 40ms without ever going silent; maxWaitMs (250ms) MUST still close it
    const feeder = setInterval(() => {
      if (t.bridge._finalizing) return;
      t.advance(40);
      t.openai.receive({ type: 'session.output_audio.delta', delta: b64(800) });
    }, 40);
    try {
      await t.finalized();
    } finally {
      clearInterval(feeder);
    }
    expect(t.twilio.close).toHaveBeenCalledTimes(1);
    expect(JSON.parse(t.db.raw.mock.calls[0][1][0]).close_reason).toBe('handoff_transfer');
  });

  test('caller speech during agent_complete post-playback buffer delays close so Marin can finish answering', async () => {
    stopClock();
    const silence600ms = Buffer.alloc(4800, 0xff).toString('base64');
    const t = setupProd({
      deps: {
        handoffStartWaitMs: 400,
        handoffPostPlaybackMs: 80,
        handoffSpeechSilenceMs: 100,
        handoffMaxWaitMs: 2500,
      },
      brainImpl: (args) => ({
        ask: jest.fn(async () => {
          args.onHandoff({ reason: 'agent_complete', owner: args.sessionKey, captured: true, at: '2026-12-02T15:50:00.000Z' });
          return 'We have your info and will call you back shortly.';
        }),
        syncSpokenTurns: jest.fn(),
        hasCompletedOutcome: jest.fn(() => true),
        end: jest.fn(async () => {}),
        softTimeouts: 0,
        hardTimeouts: 0,
        lastRan: true,
        lastUsage: { rounds: 1 },
      }),
    });
    await t.ready();
    t.openai.receive({ type: 'session.input_transcript.delta', delta: 'Sounds good.', start_ms: 100, end_ms: 400 });
    t.openai.receive({ type: 'session.delegation.created', delegation: { id: 'd-barge', target: 'client' }, offset_ms: 450 });
    await waitFor(() => t.openai.sent.some((m) => m.type === 'session.commentary.append'));

    // Farewell plays and goes silent -> 80ms post-playback timer armed
    t.advance(50);
    t.openai.receive({ type: 'session.output_audio.delta', delta: b64(800) });
    t.advance(100);
    t.openai.receive({ type: 'session.output_audio.delta', delta: silence600ms });
    // Caller speaks immediately before the 80ms post-playback timer fires
    t.advance(10);
    t.openai.receive({ type: 'session.input_transcript.delta', delta: 'Thank you so much!', start_ms: 600, end_ms: 900 });
    // Continuous trailing silence chunks from OpenAI MUST NOT re-trigger speechDone on the prior farewell
    t.advance(40);
    t.openai.receive({ type: 'session.output_audio.delta', delta: Buffer.alloc(800, 0xff).toString('base64') });
    t.advance(40);
    t.openai.receive({ type: 'session.output_audio.delta', delta: Buffer.alloc(800, 0xff).toString('base64') });
    // Past original 80ms post-playback timer (and well under 400ms start-wait) -> bridge stays open
    await pass(140);
    expect(t.bridge._finalizing).toBeNull();

    // Marin speaks closing acknowledgement ("You're welcome, have a great day!"), then silence -> closes cleanly
    t.advance(140);
    t.openai.receive({ type: 'session.output_audio.delta', delta: b64(800) });
    t.advance(100);
    t.openai.receive({ type: 'session.output_audio.delta', delta: silence600ms });
    const ackMarks = t.twilio.sent.filter((m) => m.event === 'mark');
    for (const m of ackMarks) {
      t.twilio.emit('message', JSON.stringify({ event: 'mark', mark: { name: m.mark.name } }));
    }
    await t.finalized();
    expect(t.twilio.close).toHaveBeenCalledTimes(1);
    expect(JSON.parse(t.db.raw.mock.calls[0][1][0]).handoff_reason).toBe('agent_complete');
  });

  test('pending farewell mark gets bounded grace even when it is the call first Twilio mark (sawTwilioMark=false)', async () => {
    stopClock();
    const silence600ms = Buffer.alloc(4800, 0xff).toString('base64');
    const t = setupProd({
      deps: {
        handoffStartWaitMs: 300,
        handoffPostPlaybackMs: 30,
        handoffSpeechSilenceMs: 100,
        handoffMaxWaitMs: 2000,
      },
      brainImpl: (args) => ({
        ask: jest.fn(async () => {
          args.onHandoff({ reason: 'agent_complete', owner: args.sessionKey, captured: true, at: '2026-12-02T15:50:00.000Z' });
          return 'We will call you back shortly.';
        }),
        syncSpokenTurns: jest.fn(),
        hasCompletedOutcome: jest.fn(() => true),
        end: jest.fn(async () => {}),
        softTimeouts: 0,
        hardTimeouts: 0,
        lastRan: true,
        lastUsage: { rounds: 1 },
      }),
    });
    await t.ready();
    // Do NOT seed any prior greeting mark: sawTwilioMark is still false
    expect(t.bridge.sawTwilioMark).toBe(false);
    t.openai.receive({ type: 'session.input_transcript.delta', delta: 'Please call me back.', start_ms: 100, end_ms: 400 });
    t.openai.receive({ type: 'session.delegation.created', delegation: { id: 'd-first-mark', target: 'client' }, offset_ms: 450 });
    await waitFor(() => t.openai.sent.some((m) => m.type === 'session.commentary.append'));

    t.advance(50);
    t.openai.receive({ type: 'session.output_audio.delta', delta: b64(800) });
    t.advance(100);
    t.openai.receive({ type: 'session.output_audio.delta', delta: silence600ms });
    // Past postPlaybackMs (30ms), bridge MUST still wait for the pending first mark ack
    await pass(80);
    expect(t.bridge._finalizing).toBeNull();

    // Once Twilio echoes that first mark, bridge closes cleanly after postPlaybackMs
    const firstMark = t.twilio.sent.find((m) => m.event === 'mark');
    expect(firstMark).toBeTruthy();
    t.twilio.emit('message', JSON.stringify({ event: 'mark', mark: { name: firstMark.mark.name } }));
    await t.finalized();
    expect(t.twilio.close).toHaveBeenCalledTimes(1);
    expect(JSON.parse(t.db.raw.mock.calls[0][1][0]).close_reason).toBe('handoff_agent_complete');
  });
});
