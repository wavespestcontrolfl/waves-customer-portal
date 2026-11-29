/**
 * Production GPT-Live Marin engine (PR A — GATE_VOICE_GPT_LIVE_PRODUCTION):
 * verifies gate default-dark behavior, token audience isolation, production
 * LiveBrain lifecycle (full tools, handoffs, direct-turn seeding, convo.end()),
 * and production LiveBridge ordering (pre-warmed caller lookup, zero "test line"
 * copy, commit summary + handoff strictly before twilio.close(), fail-open flags).
 */
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../models/db', () => jest.fn());

const { EventEmitter } = require('events');
const featureGates = require('../config/feature-gates');
const protocol = require('../services/voice-agent/relay-protocol');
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
  while (!cond() && Date.now() < end) await new Promise((r) => setTimeout(r, 5));
  await flush();
};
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
    _transcript: [],
    _userTurns: [],
    _turnStats: [],
    _recordTranscript: jest.fn((role, text) => { convo._transcript.push({ role, text }); }),
    send: args.send,
    endSession: args.endSession,
    interrupt: jest.fn(),
    end: jest.fn(async () => { convo.ended = true; }),
    handlePrompt: jest.fn(async (text) => {
      if (script) return script(convo, text);
      convo._recordTranscript('caller', text);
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

  test('opens a real verified RelayConversation, accepts handoffs, seeds direct turns, and calls convo.end()', async () => {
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

    // Handoff accepted in production
    expect(convo.endSession({ reason: 'transfer', captured: true })).toBe(true);
    expect(onHandoff).toHaveBeenCalledWith(expect.objectContaining({
      reason: 'transfer',
      owner: 'nonce1234567890ab',
      captured: true,
    }));
    expect(brain.pendingHandoff).toMatchObject({ reason: 'transfer', captured: true });

    // Direct turns seeded when _transcript is empty
    brain.noteDirectTurns([
      { role: 'caller', text: 'Do you cover Sarasota?' },
      { role: 'agent', text: 'Yes, we service Sarasota.' },
    ]);
    expect(convo._transcript).toEqual([
      { role: 'caller', text: 'Do you cover Sarasota?' },
      { role: 'agent', text: 'Yes, we service Sarasota.' },
    ]);
    expect(convo._userTurns).toEqual(['Do you cover Sarasota?']);

    // Second noteDirectTurns is a no-op once transcript has turns
    brain.noteDirectTurns([{ role: 'caller', text: 'Should not duplicate' }]);
    expect(convo._transcript).toHaveLength(2);

    // Production end() awaits convo.end(reason)
    await brain.end('handoff_transfer');
    expect(convo.end).toHaveBeenCalledWith('handoff_transfer');
  });

  test('production hard timeout uses PROD_TIMEOUT_REPLY without marking convo.ended before convo.end()', async () => {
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
    expect(convo.ended).toBe(false); // convo.end() still runs cleanly on close

    await brain.end('twilio_stop');
    expect(convo.end).toHaveBeenCalledWith('twilio_stop');
  });

  test('sandbox mode never seeds direct turns', async () => {
    const row = { source: protocol.VOICE_RELAY_SANDBOX_SOURCE, from_phone: '+19415550100', to_phone: '+19412412993' };
    let convo;
    const brain = await LiveBrain.open({
      callSid: CALL_SID,
      db: fakeDbForBrain(row).db,
      make: (args) => { convo = fakeProdConvo(args); return convo; },
    });
    brain.noteDirectTurns([{ role: 'caller', text: 'never store in sandbox' }]);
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
    const update = jest.fn(async () => { order.push('call_log.update'); return 1; });
    const where = jest.fn(() => ({ update }));
    const ledgerUpdate = jest.fn(async () => { order.push('ledger.update'); return 1; });
    const ledgerWhere = jest.fn(() => ({ update: ledgerUpdate }));
    const db = jest.fn((table) => (table === 'voice_gpt_live_ledger' ? { where: ledgerWhere } : { where }));
    db.raw = jest.fn((sql, bindings) => ({ sql, bindings }));

    let capturedBrainArgs = null;
    const defaultBrain = {
      ask: jest.fn(async () => 'Sure, let me get the office on the line for you.'),
      noteDirectTurns: jest.fn(() => { order.push('brain.noteDirectTurns'); }),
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
      apiKey: () => 'sk-prod-test',
      ...deps,
    });

    return {
      order, twilio, openai, bridge, db, update, ledgerUpdate, brainFactory, defaultBrain,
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

  test('transfer handoff speaks reply, commits call_log summary + gpt_live_handoff BEFORE twilio.close()', async () => {
    const t = setupProd({
      brainImpl: (args, order) => ({
        ask: jest.fn(async () => {
          args.onHandoff({ reason: 'transfer', owner: args.sessionKey, captured: false, at: '2026-11-29T05:00:00.000Z' });
          return 'Let me transfer you to the office right now.';
        }),
        noteDirectTurns: jest.fn(() => { order.push('brain.noteDirectTurns'); }),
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

    // Transfer reply was spoken before shutdown
    expect(t.openai.sent).toContainEqual({
      type: 'session.commentary.append',
      delegation_id: 'd-xfer',
      content: 'Let me transfer you to the office right now.',
    });
    // Strict ordering: brain.end -> ledger/call_log commit -> twilio.close()
    const endIdx = t.order.indexOf('brain.end');
    const updateIdx = t.order.indexOf('call_log.update');
    const closeIdx = t.order.indexOf('twilio.close');
    expect(endIdx).toBeGreaterThan(-1);
    expect(updateIdx).toBeGreaterThan(endIdx);
    expect(closeIdx).toBeGreaterThan(updateIdx);

    // Metadata update writes BOTH gpt_live (mode=production, failed=false, handoff_reason=transfer) AND gpt_live_handoff
    const [rawSql, rawBindings] = t.db.raw.mock.calls[0];
    expect(rawSql).toContain('{gpt_live_handoff}');
    const summary = JSON.parse(rawBindings[0]);
    const handoff = JSON.parse(rawBindings[1]);
    expect(summary).toMatchObject({
      mode: 'production',
      failed: false,
      handoff_reason: 'transfer',
      close_reason: 'handoff_transfer',
    });
    expect(handoff).toMatchObject({ reason: 'transfer', owner: '0123456789abcdef' });
  });

  test('OpenAI setup rejection commits failed=true BEFORE twilio.close() so /live-complete fails open to voicemail', async () => {
    const t = setupProd();
    await t.startTwilio();
    t.openai.emit('open');
    t.openai.receive({ type: 'error', error: { code: 'server_error', type: 'server_error' } });
    await t.finalized();

    const updateIdx = t.order.indexOf('call_log.update');
    const closeIdx = t.order.indexOf('twilio.close');
    expect(updateIdx).toBeGreaterThan(-1);
    expect(closeIdx).toBeGreaterThan(updateIdx);

    const summary = JSON.parse(t.db.raw.mock.calls[0][1][0]);
    expect(summary).toMatchObject({
      mode: 'production',
      failed: true,
      failed_reason: 'setup_rejected',
    });
  });

  test('OpenAI drop right after session.started with zero voice spoken marks failed=true for voicemail fallback', async () => {
    const t = setupProd({ closeReply: false });
    await t.ready();
    t.openai.emit('close');
    await t.finalized();

    const summary = JSON.parse(t.db.raw.mock.calls[0][1][0]);
    expect(summary).toMatchObject({
      mode: 'production',
      failed: true,
      failed_reason: 'openai_closed',
    });
  });

  test('caller hangup before session.started does not mark failed=true', async () => {
    const t = setupProd();
    await t.startTwilio();
    t.twilio.emit('message', JSON.stringify({ event: 'stop' }));
    await t.finalized();

    const summary = JSON.parse(t.db.raw.mock.calls[0][1][0]);
    expect(summary).toMatchObject({
      mode: 'production',
      failed: false,
      close_reason: 'twilio_stop',
    });
  });

  test('production fallback never says "test line" when brain fails', async () => {
    const t = setupProd({
      brainImpl: () => ({
        ask: jest.fn(async () => { throw new Error('boom'); }),
        noteDirectTurns: jest.fn(),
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

  test('seeds direct caller and agent turns into brain.noteDirectTurns before brain.end on close', async () => {
    const t = setupProd();
    await t.ready();
    t.openai.receive({ type: 'session.output_audio.delta', delta: b64(160) });
    t.openai.receive({ type: 'session.input_transcript.delta', delta: 'Hi, do you treat', start_ms: 100, end_ms: 400 });
    t.openai.receive({ type: 'session.input_transcript.delta', delta: ' Lakewood Ranch?', start_ms: 400, end_ms: 700 });
    t.openai.receive({ type: 'session.output_transcript.delta', delta: 'Yes, we service Lakewood Ranch!', start_ms: 900, end_ms: 1600 });
    t.twilio.emit('message', JSON.stringify({ event: 'stop' }));
    await t.finalized();

    expect(t.defaultBrain.noteDirectTurns).toHaveBeenCalledWith([
      { role: 'caller', text: 'Hi, do you treat Lakewood Ranch?' },
      { role: 'agent', text: 'Yes, we service Lakewood Ranch!' },
    ]);
    expect(t.order.indexOf('brain.noteDirectTurns')).toBeLessThan(t.order.indexOf('brain.end'));
  });
});
