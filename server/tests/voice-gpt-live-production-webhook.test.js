/**
 * Production GPT-Live Marin webhook routing, WS upgrade audience isolation,
 * ET monthly ledger reservation, and fail-open /live-complete callback
 * (GATE_VOICE_GPT_LIVE_PRODUCTION, PR 2/2).
 */
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/twilio-failure-alerts', () => ({
  alertTwilioFailure: jest.fn(() => Promise.resolve()),
  isFailureStatus: jest.fn(() => false),
  maskSid: (s) => String(s || '').slice(-4),
}));
jest.mock('../services/conversations', () => ({
  recordTouchpoint: jest.fn(async () => {}),
  syncVoiceMessageForCall: jest.fn(async () => {}),
}));
jest.mock('../services/messaging/inbound-dedupe', () => ({
  tryClaimInboundWebhook: jest.fn(async () => ({ processable: true, owned: true })),
  releaseInboundWebhook: jest.fn(async () => {}),
}));
jest.mock('../middleware/spam-block', () => ({
  checkInboundBlock: jest.fn(async () => ({ blocked: false })),
}));
jest.mock('../services/call-routing-config', () => ({
  getCallRoutingConfig: jest.fn(),
}));
jest.mock('../services/tech-line', () => ({
  ...jest.requireActual('../services/tech-line'),
  ringTargetForLine: jest.fn(async () => null),
}));
jest.mock('../services/voice-route-decision', () => ({
  decideVoiceRoute: jest.fn(),
}));
jest.mock('../services/voice-agent/relay-conversation', () => ({
  RelayConversation: jest.fn(),
}));
jest.mock('../services/voice-agent/live-bridge', () => {
  const actual = jest.requireActual('../services/voice-agent/live-bridge');
  return { ...actual, runLiveBridge: jest.fn() };
});

const mockHandleUpgrade = jest.fn();
jest.mock('ws', () => ({
  WebSocketServer: jest.fn().mockImplementation(() => ({
    handleUpgrade: mockHandleUpgrade,
    on: jest.fn(),
    emit: jest.fn(),
  })),
}));

const mockCallUpdate = jest.fn(() => Promise.resolve({}));
const mockCalls = jest.fn(() => ({ update: mockCallUpdate }));
jest.mock('twilio', () => {
  const actual = jest.requireActual('twilio');
  const client = jest.fn(() => ({ calls: mockCalls }));
  return Object.assign(client, actual);
});

const mockBurned = new Set();
let mockCallLogRow;
let mockDbImpl;
jest.mock('../models/db', () => {
  const db = jest.fn((...args) => mockDbImpl(...args));
  db.raw = jest.fn((sql, bindings) => ({ sql, bindings }));
  db.fn = { now: () => 'NOW()' };
  db.transaction = jest.fn();
  return db;
});

jest.mock('../config/feature-gates', () => {
  const actual = jest.requireActual('../config/feature-gates');
  return {
    ...actual,
    isEnabled: jest.fn((key) => {
      if (key === 'twilioVoice') return process.env.GATE_TWILIO_VOICE === 'true';
      if (key === 'voiceAiAgent') return process.env.GATE_VOICE_AI_AGENT === 'true';
      if (key === 'voiceSpanishMenu') return process.env.GATE_VOICE_SPANISH_MENU === 'true';
      return actual.isEnabled(key);
    }),
  };
});
jest.mock('../services/voice-agent/relay-server', () => {
  const actual = jest.requireActual('../services/voice-agent/relay-server');
  return {
    ...actual,
    isRelayAttached: jest.fn(() => true),
  };
});

const db = require('../models/db');
const { getCallRoutingConfig } = require('../services/call-routing-config');
const { decideVoiceRoute } = require('../services/voice-route-decision');
const { syncVoiceMessageForCall } = require('../services/conversations');
const { runLiveBridge, PER_CALL_RESERVE_USD } = require('../services/voice-agent/live-bridge');
const { attachVoiceRelay, isRelayAttached } = require('../services/voice-agent/relay-server');
const {
  mintCallToken, callTokenDigest, parseCallTokenMeta,
  LIVE_TOKEN_AUDIENCE, LIVE_PROD_TOKEN_AUDIENCE, VOICE_RELAY_SANDBOX_SOURCE,
} = require('../services/voice-agent/relay-protocol');
const voiceRouter = require('../routes/twilio-voice-webhook');

const { agentHandoffKind, isLiveEndpoint, gptLiveProdMonthlyMaxUsd, reserveGptLiveProductionCall } = voiceRouter._test;

function handlerFor(path) {
  const layer = voiceRouter.stack.find((l) => l.route && l.route.path === path);
  if (!layer) throw new Error(`no route ${path}`);
  return layer.route.stack[0].handle;
}

function mockRes() {
  const res = { statusCode: 200, body: null };
  res.status = jest.fn((code) => { res.statusCode = code; return res; });
  res.type = jest.fn(() => res);
  res.send = jest.fn((body) => { res.body = body; return res; });
  return res;
}

function makeHttpServer() {
  const listeners = {};
  return {
    on: jest.fn((ev, fn) => { (listeners[ev] = listeners[ev] || []).push(fn); }),
    listenersFor: (ev) => listeners[ev] || [],
  };
}

function makeSocket() {
  return { destroy: jest.fn(), write: jest.fn(), on: jest.fn() };
}

async function runLiveUpgrade(httpServer, path, headers) {
  const socket = makeSocket();
  const req = { url: path, headers: { host: 'portal.example.com', ...headers } };
  const handlers = httpServer.listenersFor('upgrade');
  for (const h of handlers) h(req, socket, Buffer.alloc(0));
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  return socket;
}

function defaultBurnTable(table) {
  if (table === 'voice_relay_token_burns') {
    let payload;
    const ret = jest.fn(async () => {
      if (mockBurned.has(payload.token_hash)) return [];
      mockBurned.add(payload.token_hash);
      return [{ token_hash: payload.token_hash }];
    });
    const burnChain = {
      where: jest.fn(() => burnChain),
      del: jest.fn(async () => 0),
      delete: jest.fn(async () => 0),
      insert: (row) => {
        payload = row;
        return { onConflict: () => ({ ignore: () => ({ returning: ret }) }) };
      },
    };
    return burnChain;
  }
  const chain = {
    where: jest.fn(() => chain),
    first: jest.fn(async () => mockCallLogRow),
    update: jest.fn(async () => 1),
  };
  return chain;
}

beforeEach(() => {
  jest.clearAllMocks();
  mockBurned.clear();
  mockCallLogRow = undefined;
  mockDbImpl = defaultBurnTable;
  isRelayAttached.mockReturnValue(true);
  process.env.PUBLIC_PORTAL_URL = 'https://portal.example.com';
  process.env.SERVER_DOMAIN = 'portal.example.com';
  process.env.VOICE_RELAY_WS_SECRET = 'prod-secret-key-0123456789';
  process.env.VOICE_RELAY_ENABLED = 'true';
  process.env.ANTHROPIC_API_KEY = 'anth-key';
  process.env.TWILIO_AUTH_TOKEN = 'twilio-auth-token';
  process.env.TWILIO_ACCOUNT_SID = 'AC-test';
  process.env.WAVES_FALLBACK_FORWARD_NUMBERS = '+19415550142';
});

afterEach(() => {
  delete process.env.GATE_VOICE_GPT_LIVE_PRODUCTION;
  delete process.env.GATE_VOICE_GPT_LIVE_TEST;
  delete process.env.GATE_VOICE_AI_AGENT;
  delete process.env.GATE_TWILIO_VOICE;
  delete process.env.OPENAI_API_KEY;
  delete process.env.VOICE_GPT_LIVE_MONTHLY_BUDGET_USD;
  delete process.env.WAVES_FALLBACK_FORWARD_NUMBERS;
});

describe('agentHandoffKind & isLiveEndpoint (PR 2/2)', () => {
  test('gate off keeps /ws/voice-agent on relay and refuses /ws/voice-live as relay_disabled', () => {
    delete process.env.GATE_VOICE_GPT_LIVE_PRODUCTION;
    process.env.OPENAI_API_KEY = 'sk-openai';
    expect(agentHandoffKind({ agentEndpoint: 'wss://portal.example.com/ws/voice-agent' })).toBe('relay');
    expect(agentHandoffKind({ agentEndpoint: 'wss://portal.example.com/ws/voice-live' })).toBe('relay_disabled');
    expect(isLiveEndpoint('wss://portal.example.com/ws/voice-live')).toBe(true);
    expect(isLiveEndpoint('wss://portal.example.com/ws/voice-live/')).toBe(true);
    expect(isLiveEndpoint('ws://localhost:3000/ws/voice-live')).toBe(true);
    expect(isLiveEndpoint('wss://attacker.example/ws/voice-live')).toBe(false);
  });

  test('gate on + OPENAI_API_KEY routes trusted /ws/voice-live and /ws/voice-agent to gpt_live', () => {
    process.env.GATE_VOICE_GPT_LIVE_PRODUCTION = 'true';
    process.env.OPENAI_API_KEY = 'sk-openai';
    expect(agentHandoffKind({ agentEndpoint: 'wss://portal.example.com/ws/voice-live' })).toBe('gpt_live');
    expect(agentHandoffKind({ agentEndpoint: 'wss://portal.example.com/ws/voice-agent' })).toBe('gpt_live');
    expect(agentHandoffKind({ agentEndpoint: 'wss://attacker.example/ws/voice-live' })).toBe('relay_disabled');

    delete process.env.OPENAI_API_KEY;
    expect(agentHandoffKind({ agentEndpoint: 'wss://portal.example.com/ws/voice-live' })).toBe('relay_disabled');
    expect(agentHandoffKind({ agentEndpoint: 'wss://portal.example.com/ws/voice-agent' })).toBe('relay');

    process.env.OPENAI_API_KEY = 'sk-openai';
    isRelayAttached.mockReturnValue(false);
    expect(agentHandoffKind({ agentEndpoint: 'wss://portal.example.com/ws/voice-live' })).toBe('relay_disabled');
  });
});

describe('WS upgrade audience & mode isolation (relay-server.js)', () => {
  const CALL_SID = 'CA-prod-ws-1';
  const sign = (path) => require('twilio').getExpectedTwilioSignature('twilio-auth-token', `wss://portal.example.com${path}`, {});

  test('rejects cross-audience tokens, internal call_log sources, and missing gates; opens production bridge when authorized', async () => {
    process.env.GATE_VOICE_GPT_LIVE_PRODUCTION = 'true';
    process.env.GATE_VOICE_GPT_LIVE_TEST = 'true';
    process.env.GATE_VOICE_AI_AGENT = 'true';
    process.env.OPENAI_API_KEY = 'sk-openai';

    const httpServer = makeHttpServer();
    attachVoiceRelay(httpServer);

    const prodToken = mintCallToken(CALL_SID, { audience: LIVE_PROD_TOKEN_AUDIENCE });
    const sandboxToken = mintCallToken(CALL_SID, { audience: LIVE_TOKEN_AUDIENCE });

    // 1. Sandbox token rejected against production stamp
    mockCallLogRow = {
      source: 'twilio_inbound',
      metadata: { gpt_live: { mode: 'production', voice: 'marin', stream_token_sha256: callTokenDigest(sandboxToken) } },
    };
    let path = `/ws/voice-live/${CALL_SID}/${sandboxToken}`;
    let socket = await runLiveUpgrade(httpServer, path, { 'x-twilio-signature': sign(path) });
    expect(socket.destroy).toHaveBeenCalled();
    expect(runLiveBridge).not.toHaveBeenCalled();

    // 2. Production token rejected against sandbox row
    mockCallLogRow = {
      source: VOICE_RELAY_SANDBOX_SOURCE,
      metadata: { gpt_live: { cell: '71', voice: 'marin', stream_token_sha256: callTokenDigest(prodToken) } },
    };
    path = `/ws/voice-live/${CALL_SID}/${prodToken}`;
    socket = await runLiveUpgrade(httpServer, path, { 'x-twilio-signature': sign(path) });
    expect(socket.destroy).toHaveBeenCalled();

    // 3. Production token rejected on internal source even if metadata claims production
    mockCallLogRow = {
      source: 'tech_voice',
      metadata: { gpt_live: { mode: 'production', voice: 'marin', stream_token_sha256: callTokenDigest(prodToken) } },
    };
    socket = await runLiveUpgrade(httpServer, path, { 'x-twilio-signature': sign(path) });
    expect(socket.destroy).toHaveBeenCalled();

    // 4. Production token rejected when GATE_VOICE_GPT_LIVE_PRODUCTION is off
    mockCallLogRow = {
      source: 'twilio_inbound',
      metadata: { gpt_live: { mode: 'production', voice: 'marin', language: 'es', stream_token_sha256: callTokenDigest(prodToken) } },
    };
    delete process.env.GATE_VOICE_GPT_LIVE_PRODUCTION;
    socket = await runLiveUpgrade(httpServer, path, { 'x-twilio-signature': sign(path) });
    expect(socket.destroy).toHaveBeenCalled();

    // 4b. Production token rejected on collections_voice row
    process.env.GATE_VOICE_GPT_LIVE_PRODUCTION = 'true';
    mockCallLogRow = {
      source: 'collections_voice',
      metadata: { gpt_live: { mode: 'production', voice: 'marin', stream_token_sha256: callTokenDigest(prodToken) } },
    };
    socket = await runLiveUpgrade(httpServer, path, { 'x-twilio-signature': sign(path) });
    expect(socket.destroy).toHaveBeenCalled();

    // 5. Authorized production token opens runLiveBridge with production params + sessionKey/generation
    mockCallLogRow = {
      source: 'twilio_inbound',
      metadata: { gpt_live: { mode: 'production', voice: 'marin', language: 'es', stream_token_sha256: callTokenDigest(prodToken) } },
    };
    const ws = { id: 'live-ws' };
    mockHandleUpgrade.mockImplementationOnce((req, s, head, cb) => cb(ws));
    socket = await runLiveUpgrade(httpServer, path, { 'x-twilio-signature': sign(path) });
    expect(socket.destroy).not.toHaveBeenCalled();
    const meta = parseCallTokenMeta(prodToken);
    expect(runLiveBridge).toHaveBeenCalledWith(ws, {
      callSid: CALL_SID,
      voice: 'marin',
      cell: 'prod',
      mode: 'production',
      sessionKey: meta.nonce,
      sessionGeneration: parseInt(meta.nonce.slice(0, 12), 16),
      language: 'es',
    });
  });
});

describe('monthly production budget ledger (reserveGptLiveProductionCall)', () => {
  test('gptLiveProdMonthlyMaxUsd defaults to 50 and rejects invalid strings', () => {
    delete process.env.VOICE_GPT_LIVE_MONTHLY_BUDGET_USD;
    expect(gptLiveProdMonthlyMaxUsd()).toBe(50);
    process.env.VOICE_GPT_LIVE_MONTHLY_BUDGET_USD = '75.5';
    expect(gptLiveProdMonthlyMaxUsd()).toBe(75.5);
    for (const bad of ['', '-1', '$50', 'fifty', '10.12345']) {
      process.env.VOICE_GPT_LIVE_MONTHLY_BUDGET_USD = bad;
      expect(gptLiveProdMonthlyMaxUsd()).toBeNull();
    }
  });

  function setupProdReserveDb({ usd = 0, claimed = true, stampRows = 1 } = {}) {
    const ledgerUpdate = jest.fn(async () => 0);
    const ledgerFirst = jest.fn(async () => ({ usd }));
    const ledgerInsert = jest.fn(() => ledger);
    const returning = jest.fn(async () => (claimed ? [{ call_sid: 'CA-prod-1' }] : []));
    const ledger = {
      where: jest.fn(() => ledger),
      whereNull: jest.fn(() => ledger),
      whereRaw: jest.fn(() => ledger),
      update: ledgerUpdate,
      first: ledgerFirst,
      insert: ledgerInsert,
      onConflict: jest.fn(() => ledger),
      ignore: jest.fn(() => ledger),
      returning,
    };
    const callLogUpdate = jest.fn(async () => stampRows);
    const callLog = {
      where: jest.fn((arg) => {
        if (typeof arg === 'function') {
          arg({ whereNull: jest.fn(() => ({ orWhereNotIn: jest.fn() })) });
        }
        return callLog;
      }),
      whereRaw: jest.fn(() => callLog),
      update: callLogUpdate,
    };
    const trx = jest.fn((table) => (table === 'voice_gpt_live_ledger' ? ledger : callLog));
    trx.raw = jest.fn((sql, bindings) => ({ sql, bindings }));
    trx.fn = { now: () => 'NOW()' };
    db.transaction.mockImplementation(async (fn) => fn(trx));
    return { trx, ledger, ledgerInsert, callLogUpdate };
  }

  test('enforces monthly cap under production lock and refuses when monthly spend + reserve exceeds budget', async () => {
    const token = mintCallToken('CA-prod-1', { audience: LIVE_PROD_TOKEN_AUDIENCE });
    process.env.VOICE_GPT_LIVE_MONTHLY_BUDGET_USD = '50';

    const okDb = setupProdReserveDb({ usd: 12.5 });
    const ok = await reserveGptLiveProductionCall('CA-prod-1', { voice: 'marin', token, language: 'es' });
    expect(ok).toBe(true);
    expect(okDb.trx.raw).toHaveBeenCalledWith('SELECT pg_advisory_xact_lock(hashtext(?))', ['voice_gpt_live_prod_budget']);
    expect(okDb.ledger.where).toHaveBeenCalledWith({ mode: 'production' });
    expect(okDb.ledgerInsert).toHaveBeenCalledWith({
      call_sid: 'CA-prod-1',
      mode: 'production',
      reserved_usd: PER_CALL_RESERVE_USD,
    });
    const mergedMeta = JSON.parse(okDb.callLogUpdate.mock.calls[0][0].metadata.bindings[0]);
    expect(mergedMeta.caller_language).toBe('es');
    expect(mergedMeta.gpt_live).toMatchObject({
      mode: 'production',
      voice: 'marin',
      language: 'es',
      stream_token_sha256: callTokenDigest(token),
    });

    const fullDb = setupProdReserveDb({ usd: 49.9 });
    const refused = await reserveGptLiveProductionCall('CA-prod-1', { voice: 'marin', token });
    expect(refused).toBe(false);
    expect(fullDb.ledgerInsert).not.toHaveBeenCalled();
    expect(fullDb.callLogUpdate).not.toHaveBeenCalled();
  });

  test('reuseUnadmitted rotates stream token on existing unadmitted row, refuses admitted/settled rows, and reserves when absent', async () => {
    const token2 = mintCallToken('CA-lang-1', { audience: LIVE_PROD_TOKEN_AUDIENCE });

    // 1. Existing unadmitted row -> skips duplicate insert and updates existing gpt_live stamp
    const reuseDb = setupProdReserveDb({ usd: 49.9 }); // even near monthly cap, existing reservation already holds its reserve
    reuseDb.ledger.first.mockImplementationOnce(async () => ({ admitted_at: null, cost_usd: null }));
    const reused = await reserveGptLiveProductionCall('CA-lang-1', { voice: 'marin', token: token2, language: 'es', reuseUnadmitted: true });
    expect(reused).toBe(true);
    expect(reuseDb.ledgerInsert).not.toHaveBeenCalled();
    expect(reuseDb.callLogUpdate).toHaveBeenCalledTimes(1);
    const rotatedMeta = JSON.parse(reuseDb.callLogUpdate.mock.calls[0][0].metadata.bindings[0]);
    expect(rotatedMeta.caller_language).toBe('es');
    expect(rotatedMeta.gpt_live.stream_token_sha256).toBe(callTokenDigest(token2));

    // 2. Existing already-admitted row -> throws even with reuseUnadmitted: true
    const admittedDb = setupProdReserveDb({ usd: 0 });
    admittedDb.ledger.first.mockImplementationOnce(async () => ({ admitted_at: '2026-11-29T09:00:00Z', cost_usd: null }));
    await expect(reserveGptLiveProductionCall('CA-lang-1', { voice: 'marin', token: token2, reuseUnadmitted: true }))
      .rejects.toThrow(/already used or settled/);

    // 3. No ledger row yet (e.g. daytime staff-ring press-2 Spanish) -> inserts fresh reservation
    const freshDb = setupProdReserveDb({ usd: 0 });
    freshDb.ledger.first
      .mockImplementationOnce(async () => undefined)
      .mockImplementationOnce(async () => ({ usd: 0 }));
    const fresh = await reserveGptLiveProductionCall('CA-lang-1', { voice: 'marin', token: token2, language: 'es', reuseUnadmitted: true });
    expect(fresh).toBe(true);
    expect(freshDb.ledgerInsert).toHaveBeenCalledTimes(1);
  });
});

describe('/voice answers-first & /call-complete backstop routing', () => {
  function setupWebhookDb({ budgetUsd = 5, callLogUpdated = 1 } = {}) {
    const callLogFirst = jest.fn(async () => null);
    const callLogUpdate = jest.fn(async () => callLogUpdated);
    const customerChain = {
      where: jest.fn(() => customerChain),
      orWhere: jest.fn(() => customerChain),
      whereNull: jest.fn(() => customerChain),
      whereRaw: jest.fn(() => customerChain),
      orderBy: jest.fn(() => customerChain),
      limit: jest.fn(async () => [{ id: 77, first_name: 'Pat', phone: '+19415550100' }]),
    };
    const callLogChain = {
      where: jest.fn((arg) => {
        if (typeof arg === 'function') {
          arg({ whereNull: jest.fn(() => ({ orWhereNotIn: jest.fn() })) });
        }
        return callLogChain;
      }),
      whereRaw: jest.fn(() => callLogChain),
      first: callLogFirst,
      select: jest.fn(() => callLogChain),
      update: callLogUpdate,
      insert: jest.fn(() => Object.assign(Promise.resolve([1]), { returning: jest.fn(async () => [{ id: 1 }]) })),
    };
    const ledger = {
      where: jest.fn(() => ledger),
      whereNull: jest.fn(() => ledger),
      whereRaw: jest.fn(() => ledger),
      update: jest.fn(async () => 0),
      first: jest.fn(async () => ({ usd: budgetUsd })),
      insert: jest.fn(() => ledger),
      onConflict: jest.fn(() => ledger),
      ignore: jest.fn(() => ledger),
      returning: jest.fn(async () => [{ call_sid: 'CA-prod-route-1' }]),
    };
    mockDbImpl = (table) => {
      if (table === 'customers') return customerChain;
      if (table === 'voice_gpt_live_ledger') return ledger;
      return callLogChain;
    };
    const trx = jest.fn((table) => mockDbImpl(table));
    trx.raw = jest.fn((sql, bindings) => ({ sql, bindings }));
    trx.fn = { now: () => 'NOW()' };
    db.transaction.mockImplementation(async (fn) => fn(trx));
    return { callLogUpdate, ledger };
  }

  beforeEach(() => {
    process.env.GATE_TWILIO_VOICE = 'true';
    process.env.GATE_VOICE_AI_AGENT = 'true';
    process.env.GATE_VOICE_GPT_LIVE_PRODUCTION = 'true';
    process.env.OPENAI_API_KEY = 'sk-openai';
    getCallRoutingConfig.mockResolvedValue({
      agentEndpoint: 'wss://portal.example.com/ws/voice-live',
      noAnswerBackstopEnabled: true,
      ringTimeoutSec: 20,
      spanishMenuEnabled: false,
    });
  });

  test('/voice answers-first emits <Connect action="/api/webhooks/twilio/live-complete"><Stream .../> and fails open to voicemail when budget is full', async () => {
    const voiceHandler = handlerFor('/voice');
    decideVoiceRoute.mockReturnValue({ action: 'agent', reason: 'after_hours' });

    setupWebhookDb({ budgetUsd: 5 });
    const req = {
      query: {},
      headers: { host: 'portal.example.com', 'x-forwarded-proto': 'https' },
      body: { CallSid: 'CA-prod-route-1', From: '+19415550100', To: '+19415550001', CallStatus: 'ringing', Direction: 'inbound' },
    };
    const res = mockRes();
    await voiceHandler(req, res);
    expect(res.body).toContain('<Play>');
    expect(res.body).toContain('<Connect action="/api/webhooks/twilio/live-complete">');
    expect(res.body).toMatch(/<Stream url="wss:\/\/portal\.example\.com\/ws\/voice-live\/CA-prod-route-1\/[^"]+"\/>/);
    expect(mockCalls).toHaveBeenCalledWith('CA-prod-route-1');
    expect(mockCallUpdate).toHaveBeenCalledWith({ timeLimit: 600 });

    // Budget full -> fail open to voicemail, never dead air
    setupWebhookDb({ budgetUsd: 50 });
    const resFull = mockRes();
    await voiceHandler(req, resFull);
    expect(resFull.body).not.toContain('<Connect');
    expect(resFull.body).toContain('<Record');
  });

  test('a tech line whose cell does not ring (holder off today) rings the office list, never the answers-first agent', async () => {
    process.env.GATE_TECH_LINES = 'true';
    try {
      decideVoiceRoute.mockReturnValue({ action: 'agent', reason: 'after_hours' });
      setupWebhookDb({ budgetUsd: 5 });
      const res = mockRes();
      await handlerFor('/voice')({
        query: {},
        headers: { host: 'portal.example.com', 'x-forwarded-proto': 'https' },
        body: { CallSid: 'CA-tech-off-1', From: '+19415550100', To: '+19412077661', CallStatus: 'ringing', Direction: 'inbound' },
      }, res);
      expect(res.body).toContain('+19415550142');
      expect(res.body).not.toContain('<Connect');
    } finally { delete process.env.GATE_TECH_LINES; }
  });

  test('/call-complete no-answer backstop connects to live stream, and fails open to voicemail when budget is full', async () => {
    const completeHandler = handlerFor('/call-complete');
    decideVoiceRoute.mockReturnValue({ action: 'agent', reason: 'after_dial_no_answer' });

    setupWebhookDb({ budgetUsd: 1 });
    const req = {
      query: {},
      headers: { host: 'portal.example.com', 'x-forwarded-proto': 'https' },
      body: { CallSid: 'CA-prod-route-1', DialCallStatus: 'no-answer', DialCallDuration: '0', From: '+19415550100', To: '+19415550001' },
    };
    const res = mockRes();
    await completeHandler(req, res);
    expect(res.body).toContain('<Connect action="/api/webhooks/twilio/live-complete">');
    expect(res.body).toContain('wss://portal.example.com/ws/voice-live/CA-prod-route-1/');

    setupWebhookDb({ budgetUsd: 50 });
    const resFull = mockRes();
    await completeHandler(req, resFull);
    expect(resFull.body).not.toContain('<Connect');
    expect(resFull.body).toContain('<Record');
  });

  test('/call-complete skips GPT-Live Marin, ledger reserve, Twilio cap update, and voicemail when parent CallStatus is already terminal', async () => {
    const completeHandler = handlerFor('/call-complete');
    decideVoiceRoute.mockReturnValue({ action: 'agent', reason: 'backstop_no-answer' });

    for (const terminalStatus of ['completed', 'canceled']) {
      jest.clearAllMocks();
      const { callLogUpdate, ledger } = setupWebhookDb({ budgetUsd: 1 });
      const res = mockRes();
      await completeHandler({
        query: {},
        headers: { host: 'portal.example.com', 'x-forwarded-proto': 'https' },
        body: {
          CallSid: 'CA-hungup-1',
          CallStatus: terminalStatus,
          CallDuration: '6',
          DialCallStatus: 'no-answer',
          DialCallDuration: '0',
          From: '+19415550100',
          To: '+19415550001',
        },
      }, res);
      expect(res.body).toMatch(/<Response\/>|<Response><\/Response>/);
      expect(res.body).not.toContain('<Connect');
      expect(res.body).not.toContain('<Record');
      expect(ledger.insert).not.toHaveBeenCalled();
      expect(mockCalls).not.toHaveBeenCalled();
      expect(mockCallUpdate).not.toHaveBeenCalled();
      expect(callLogUpdate).toHaveBeenCalledTimes(1);
      const written = callLogUpdate.mock.calls[0][0];
      expect(written.answered_by).toBe('missed');
      expect(written.call_outcome).toBeUndefined();
      expect(written.status).toBe(terminalStatus === 'completed' ? 'completed' : 'no-answer');
      // Parent full CallDuration (6) is compared alongside dial leg (0) + relay offset without double-counting relay time
      expect(written.duration_seconds.bindings).toEqual([6, 0]);
      expect(written.duration_seconds.sql).toContain('GREATEST(COALESCE(duration_seconds, 0), ?, ');
    }

    // Tech-line hangup still stamps tech_line_unaccepted_leg so carrier voicemail recordings stay superseded, without dialing office
    jest.clearAllMocks();
    const techDb = setupWebhookDb({ budgetUsd: 1 });
    const techRes = mockRes();
    await completeHandler({
      query: { stage: 'tech_line' },
      headers: { host: 'portal.example.com', 'x-forwarded-proto': 'https' },
      body: {
        CallSid: 'CA-tech-hungup-1',
        CallStatus: 'completed',
        CallDuration: '9',
        DialCallSid: 'CA-tech-child-vm',
        DialCallStatus: 'completed',
        DialCallDuration: '5',
        From: '+19415550100',
        To: '+19415550002',
      },
    }, techRes);
    expect(techRes.body).toMatch(/<Response\/>|<Response><\/Response>/);
    expect(techRes.body).not.toContain('<Dial');
    expect(techRes.body).not.toContain('<Connect');
    expect(techDb.callLogUpdate).toHaveBeenCalledTimes(2);
    expect(techDb.callLogUpdate.mock.calls[0][0].metadata.sql).toContain('tech_line_unaccepted_leg');
    expect(techDb.callLogUpdate.mock.calls[0][0].metadata.bindings).toEqual([JSON.stringify('CA-tech-child-vm')]);
    expect(techDb.callLogUpdate.mock.calls[1][0].duration_seconds.bindings).toEqual([9, 5]);

    // Helper contract: ended parent on no-answer/busy never fires Twilio dial-failure alert; genuine failed still can
    expect(voiceRouter._test.shouldAlertInboundDialFailure({ status: 'no-answer', shouldRecordVoicemail: false, parentCallEnded: true })).toBe(false);
    expect(voiceRouter._test.shouldAlertInboundDialFailure({ status: 'busy', shouldRecordVoicemail: false, parentCallEnded: true })).toBe(false);
    expect(voiceRouter._test.resolveInboundDialCompletion({ status: 'no-answer', duration: 0, forwardAccepted: false, parentCallEnded: true })).toEqual({
      shouldRecordVoicemail: false,
      answeredBy: 'missed',
    });
    expect(voiceRouter._test.endedParentCallStatus({ CallStatus: 'completed' })).toBe('completed');
    expect(voiceRouter._test.endedParentCallStatus({ CallStatus: 'in-progress' })).toBeNull();
    expect(voiceRouter._test.endedParentCallStatus({})).toBeNull();

    // Caller still on the line (CallStatus='in-progress') MUST still connect to Marin
    jest.clearAllMocks();
    setupWebhookDb({ budgetUsd: 1 });
    const liveRes = mockRes();
    await completeHandler({
      query: {},
      headers: { host: 'portal.example.com', 'x-forwarded-proto': 'https' },
      body: {
        CallSid: 'CA-still-live-1',
        CallStatus: 'in-progress',
        DialCallStatus: 'no-answer',
        DialCallDuration: '0',
        From: '+19415550100',
        To: '+19415550001',
      },
    }, liveRes);
    expect(liveRes.body).toContain('<Connect action="/api/webhooks/twilio/live-complete">');
    expect(liveRes.body).toContain('wss://portal.example.com/ws/voice-live/CA-still-live-1/');
    expect(mockCalls).toHaveBeenCalledWith('CA-still-live-1');
  });

  test('/voice?lang=menu reuses unadmitted reservation for both press-2 Spanish and non-2 English continuation', async () => {
    process.env.GATE_VOICE_SPANISH_MENU = 'true';
    getCallRoutingConfig.mockResolvedValue({
      agentEndpoint: 'wss://portal.example.com/ws/voice-live',
      noAnswerBackstopEnabled: true,
      ringTimeoutSec: 20,
      spanishMenuEnabled: true,
    });
    decideVoiceRoute.mockReturnValue({ action: 'agent', reason: 'after_hours' });
    const voiceHandler = handlerFor('/voice');

    // Press 2 -> Spanish GPT-Live Connect without dropping to voicemail
    const esDb = setupWebhookDb({ budgetUsd: 5 });
    esDb.ledger.first.mockImplementationOnce(async () => ({ admitted_at: null, cost_usd: null }));
    const esRes = mockRes();
    await voiceHandler({
      query: { lang: 'menu' },
      headers: { host: 'portal.example.com', 'x-forwarded-proto': 'https' },
      body: { CallSid: 'CA-menu-1', From: '+19415550100', To: '+19415550001', CallStatus: 'in-progress', Direction: 'inbound', Digits: '2' },
    }, esRes);
    expect(esRes.body).toContain('<Connect action="/api/webhooks/twilio/live-complete?lang=es">');
    expect(esRes.body).toContain('wss://portal.example.com/ws/voice-live/CA-menu-1/');
    expect(esRes.body).not.toContain('<Record');
    expect(esDb.ledger.insert).not.toHaveBeenCalled();

    // Non-2 key -> continues to English GPT-Live Connect (replaying disclosure)
    const enDb = setupWebhookDb({ budgetUsd: 5 });
    enDb.ledger.first.mockImplementationOnce(async () => ({ admitted_at: null, cost_usd: null }));
    const enRes = mockRes();
    await voiceHandler({
      query: { lang: 'menu' },
      headers: { host: 'portal.example.com', 'x-forwarded-proto': 'https' },
      body: { CallSid: 'CA-menu-1', From: '+19415550100', To: '+19415550001', CallStatus: 'in-progress', Direction: 'inbound', Digits: '1' },
    }, enRes);
    expect(enRes.body).toContain('<Play>');
    expect(enRes.body).toContain('<Connect action="/api/webhooks/twilio/live-complete">');
    expect(enRes.body).not.toContain('<Record');
    expect(enDb.ledger.insert).not.toHaveBeenCalled();

    delete process.env.GATE_VOICE_SPANISH_MENU;
  });
});

describe('POST /api/webhooks/twilio/live-complete', () => {
  function setupCompleteRow(row) {
    const update = jest.fn(async () => 1);
    const chain = {
      where: jest.fn(() => chain),
      whereRaw: jest.fn(() => chain),
      first: jest.fn(async () => row),
      update,
    };
    mockDbImpl = () => chain;
    return { chain, update };
  }

  test('normal completion syncs inbox and returns bare <Response/>', async () => {
    setupCompleteRow({
      status: 'in-progress',
      answered_by: 'ai_agent',
      call_outcome: 'ai_handled',
      metadata: { gpt_live: { mode: 'production', close_reason: 'twilio_stop', failed: false } },
    });
    const handler = handlerFor('/live-complete');
    const res = mockRes();
    await handler({ query: {}, body: { CallSid: 'CA-done-1', CallStatus: 'completed' } }, res);
    expect(res.body).toMatch(/<Response\/>|<Response><\/Response>/);
    expect(syncVoiceMessageForCall).toHaveBeenCalledWith('CA-done-1');
  });

  test('transfer handoff rings staff once via appendRelayTransfer', async () => {
    setupCompleteRow({
      status: 'in-progress',
      answered_by: 'ai_agent',
      call_outcome: 'ai_transferred',
      metadata: {
        relay_session_claim_owner: 'nonce-1234',
        gpt_live: { mode: 'production', close_reason: 'handoff_transfer', failed: false },
        gpt_live_handoff: { reason: 'transfer', owner: 'nonce-1234' },
      },
    });
    const handler = handlerFor('/live-complete');
    const res = mockRes();
    await handler({ query: {}, body: { CallSid: 'CA-xfer-1', CallStatus: 'in-progress' } }, res);
    expect(res.body).toContain('<Dial');
    expect(res.body).toContain('+19415550142');
  });

  test('bridge failure or Twilio error falls open to Waves voicemail preserving ?lang=es', async () => {
    const { update } = setupCompleteRow({
      status: 'in-progress',
      answered_by: 'ai_agent',
      call_outcome: null,
      metadata: { gpt_live: { mode: 'production', close_reason: 'openai_closed', failed: true } },
    });
    const handler = handlerFor('/live-complete');
    const res = mockRes();
    await handler({ query: { lang: 'es' }, body: { CallSid: 'CA-fail-1', CallStatus: 'in-progress' } }, res);
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ answered_by: 'voicemail', call_outcome: 'voicemail' }));
    expect(res.body).toContain('<Record');
    expect(res.body).toContain('es-US');
    expect(syncVoiceMessageForCall).toHaveBeenCalledWith('CA-fail-1');

    // Twilio ErrorCode + unadmitted mid-call failure also drops to voicemail
    setupCompleteRow({
      status: 'in-progress',
      answered_by: 'ai_agent',
      call_outcome: null,
      metadata: { gpt_live: { mode: 'production' } },
    });
    const resErr = mockRes();
    await handler({ query: {}, body: { CallSid: 'CA-fail-2', CallStatus: 'in-progress', ErrorCode: '64102' } }, resErr);
    expect(resErr.body).toContain('<Record');
  });

  test('refuses internal or collections call_log sources with bare <Hangup/> and no sync/voicemail', async () => {
    for (const source of [VOICE_RELAY_SANDBOX_SOURCE, 'tech_voice', 'collections_voice']) {
      jest.clearAllMocks();
      setupCompleteRow({
        source,
        status: 'in-progress',
        answered_by: 'ai_agent',
        call_outcome: null,
        metadata: { gpt_live: { mode: 'production', failed: true } },
      });
      const handler = handlerFor('/live-complete');
      const res = mockRes();
      await handler({ query: {}, body: { CallSid: `CA-${source}`, CallStatus: 'in-progress', ErrorCode: '64102' } }, res);
      expect(res.body).toContain('<Hangup/>');
      expect(res.body).not.toContain('<Record');
      expect(res.body).not.toContain('<Dial');
      expect(syncVoiceMessageForCall).not.toHaveBeenCalled();
    }
  });
});
