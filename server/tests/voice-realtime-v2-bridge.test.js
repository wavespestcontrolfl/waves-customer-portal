const EventEmitter = require('events');

const mockAdmitReservation = jest.fn(async () => true);
const mockExecuteTool = jest.fn(async () => 'Tool executed ok.');
const mockPreloadCallerContext = jest.fn(async () => ({
  officeOpen: true, callerVerified: true, attested: true, customerTier: 'full',
  customer: { id: 'cust-1', phone: '+19415550101', first_name: 'Alice' },
  lines: ['Office is currently OPEN.', 'Verified primary caller: Alice.'],
}));
const mockAuditRealtimeTranscript = jest.fn(() => ({ passed: true, violations: [], toolCount: 1, turnCount: 1 }));
const mockWriteHandoffPacket = jest.fn(async () => ({ rows: 1, contextAvailable: true }));
const mockRevertHandoffPacket = jest.fn(async () => null);

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/voice-agent/live-bridge', () => {
  const actual = jest.requireActual('../services/voice-agent/live-bridge');
  return { ...actual, admitReservation: mockAdmitReservation };
});
jest.mock('../services/voice-agent/realtime-v2-tools', () => {
  const actual = jest.requireActual('../services/voice-agent/realtime-v2-tools');
  return { ...actual, preloadCallerContext: mockPreloadCallerContext, executeRealtimeV2Tool: mockExecuteTool };
});
jest.mock('../services/voice-agent/realtime-v2-prompt', () => {
  const actual = jest.requireActual('../services/voice-agent/realtime-v2-prompt');
  return { ...actual, auditRealtimeTranscript: mockAuditRealtimeTranscript };
});
jest.mock('../services/voice-agent/relay-transfer', () => {
  const actual = jest.requireActual('../services/voice-agent/relay-transfer');
  return { ...actual, writeHandoffPacket: mockWriteHandoffPacket, revertHandoffPacket: mockRevertHandoffPacket };
});

const { OPENAI_VOICE_REALTIME } = require('../config/models');
const { linearToMulaw } = require('../services/voice-agent/live-bridge');
const {
  OpenAIRealtimeAdapter, RealtimeV2Bridge, runRealtimeV2Bridge, realtimeResponseCostUsd, MAX_CALL_MS, SILENCE_TIMEOUT_MS, STARTUP_DEADLINE_MS,
} = require('../services/voice-agent/realtime-v2-bridge');

function makeWs() {
  const ws = new EventEmitter();
  ws.readyState = 1;
  ws.sent = [];
  ws.closed = false;
  ws.send = jest.fn((msg) => { ws.sent.push(JSON.parse(msg)); });
  ws.close = jest.fn(() => { ws.readyState = 3; ws.closed = true; ws.emit('close'); });
  return ws;
}

async function flushMicrotasks() {
  for (let i = 0; i < 12; i += 1) await Promise.resolve();
}

function makeMockDb(fromPhone = '+19415550101', events = []) {
  const ledgerUpdates = [];
  const callUpdates = [];
  const db = jest.fn((table) => {
    if (table === 'call_log') {
      const q = {
        where: () => q, whereRaw: () => q,
        first: async () => ({ from_phone: fromPhone, source: 'voice_relay_sandbox' }),
        update: async (patch) => { events.push('call_log_update'); callUpdates.push(patch); return 1; },
      };
      return q;
    }
    if (table === 'voice_gpt_live_ledger') {
      return { where: () => ({ update: async (patch) => { events.push('ledger_update'); ledgerUpdates.push(patch); return 1; } }) };
    }
    return {};
  });
  db.raw = (sql, params) => ({ sql, params });
  return { db, ledgerUpdates, callUpdates };
}

describe('realtime-v2-bridge & routing wiring', () => {
  const savedEnv = {
    v2: process.env.GATE_VOICE_REALTIME_V2, liveTest: process.env.GATE_VOICE_GPT_LIVE_TEST,
    v2Default: process.env.VOICE_SANDBOX_V2_DEFAULT, allowlist: process.env.GATE_VOICE_AI_ALLOWLIST_BOOKING, openaiKey: process.env.OPENAI_API_KEY,
  };

  beforeEach(() => {
    jest.clearAllMocks();
    mockExecuteTool.mockReset();
    mockExecuteTool.mockImplementation(async () => 'Tool executed ok.');
    jest.useFakeTimers();
    process.env.GATE_VOICE_REALTIME_V2 = 'true';
    process.env.GATE_VOICE_GPT_LIVE_TEST = 'true';
    process.env.VOICE_SANDBOX_V2_DEFAULT = 'false';
    process.env.GATE_VOICE_AI_ALLOWLIST_BOOKING = 'true';
    process.env.OPENAI_API_KEY = 'sk-test-v2';
    mockAdmitReservation.mockResolvedValue(true);
    mockAuditRealtimeTranscript.mockReturnValue({ passed: true, violations: [], toolCount: 1, turnCount: 1 });
  });

  afterEach(() => { jest.useRealTimers(); });

  afterAll(() => {
    process.env.GATE_VOICE_REALTIME_V2 = savedEnv.v2;
    process.env.GATE_VOICE_GPT_LIVE_TEST = savedEnv.liveTest;
    process.env.VOICE_SANDBOX_V2_DEFAULT = savedEnv.v2Default;
    process.env.GATE_VOICE_AI_ALLOWLIST_BOOKING = savedEnv.allowlist;
    process.env.OPENAI_API_KEY = savedEnv.openaiKey;
  });

  test('OpenAIRealtimeAdapter sends session.update, maps audio/truncation, and prices modality tokens', () => {
    const oaiWs = makeWs();
    const events = [];
    const adapter = new OpenAIRealtimeAdapter({ apiKey: 'sk-test', socketFactory: () => oaiWs, onEvent: (e) => events.push(e) });
    adapter.connect({ instructions: 'Be helpful.', tools: [{ type: 'function', name: 'get_pricing' }] });
    oaiWs.emit('open');
    expect(oaiWs.sent[0]).toEqual({
      type: 'session.update',
      session: expect.objectContaining({
        type: 'realtime', model: OPENAI_VOICE_REALTIME, instructions: 'Be helpful.',
        audio: {
          input: { format: { type: 'audio/pcmu' }, turn_detection: { type: 'server_vad', threshold: 0.55, prefix_padding_ms: 350, silence_duration_ms: 850, create_response: false, interrupt_response: true } },
          output: { format: { type: 'audio/pcmu' }, voice: 'marin' },
        },
      }),
    });
    oaiWs.emit('message', JSON.stringify({ type: 'session.updated' }));
    oaiWs.emit('message', JSON.stringify({ type: 'response.created', response: { id: 'resp-1' } }));
    oaiWs.emit('message', JSON.stringify({ type: 'response.output_audio.delta', delta: 'AAAA', item_id: 'item-1', content_index: 0 }));
    oaiWs.emit('message', JSON.stringify({ type: 'input_audio_buffer.speech_started' }));
    oaiWs.emit('message', JSON.stringify({ type: 'response.done', response: { id: 'resp-1', status: 'completed', output: [], usage: { input_tokens: 1000, output_tokens: 500 } } }));
    expect(events.map((e) => e.type)).toEqual(['transport_open', 'session_ready', 'response_created', 'audio_delta', 'barge_in', 'response_done']);
    adapter.truncateItem('item-1', 0, 240);
    expect(oaiWs.sent[oaiWs.sent.length - 1]).toEqual({ type: 'conversation.item.truncate', item_id: 'item-1', content_index: 0, audio_end_ms: 240 });

    const usd = realtimeResponseCostUsd({
      input_tokens: 2000, output_tokens: 1000,
      input_token_details: { audio_tokens: 1000, text_tokens: 1000, cached_tokens_details: { audio_tokens: 500, text_tokens: 500 } },
      output_token_details: { audio_tokens: 1000, text_tokens: 0 },
    });
    expect(usd).toBe(0.0824); // (500*32 + 500*4 + 1000*0.4 + 1000*64) / 1e6 = 0.0824
    expect(realtimeResponseCostUsd({ input_tokens: 0, output_tokens: 500, output_token_details: { audio_tokens: 0, text_tokens: 500 } })).toBe(0.012);
    expect(realtimeResponseCostUsd({ input_tokens: 1000, output_tokens: 500 }, 'gpt-realtime-mini')).toBe(0.02); // (1000*10 + 500*20)/1e6
    expect(realtimeResponseCostUsd({ input_tokens: 100, output_tokens: 50 }, 'unknown-model')).toBeNull();
    expect(realtimeResponseCostUsd(null)).toBeNull();
  });

  test('a question a tool left is out once the agent has spoken; words before that are not its answer', async () => {
    const twilio = makeWs();
    const oaiWs = makeWs();
    const { db } = makeMockDb('+19415550101', []);
    const b = new RealtimeV2Bridge(twilio, { callSid: 'CA-ok', mode: 'production', sessionKey: 'sk-1', sessionGeneration: 9 }, { db: () => db, openaiSocketFactory: () => oaiWs }).start();
    twilio.emit('message', JSON.stringify({ event: 'start', start: { callSid: 'CA-ok', streamSid: 'ST-ok' } }));
    await flushMicrotasks();
    oaiWs.emit('open');
    oaiWs.emit('message', JSON.stringify({ type: 'session.updated' }));
    const asked = { stamp: 'list', turn: null, at: 'then' };
    b.linkedAsks.set('visit', asked);
    oaiWs.emit('message', JSON.stringify({ type: 'input_audio_buffer.speech_stopped' }));
    expect(asked.turn).toBeNull();
    oaiWs.emit('message', JSON.stringify({ type: 'response.output_audio_transcript.done', transcript: 'Both, or only the lawn care?' }));
    oaiWs.emit('message', JSON.stringify({ type: 'input_audio_buffer.speech_stopped' }));
    expect([asked.turn, b.callerTurns]).toEqual([1, 2]);
    expect(asked.stamp).toBe('list');

    // One second of a new question is on its way to the phone: cut off before it played, it was not heard.
    const say = (type, over) => oaiWs.emit('message', JSON.stringify({ type, ...over }));
    const question = (id) => {
      b.linkedAsks.set('visit', { stamp: 'list', turn: null, at: 'then' });
      say('response.created', { response: { id } });
      say('response.output_audio.delta', { delta: Buffer.alloc(8000, 255).toString('base64'), item_id: id, content_index: 0 });
    };
    question('unheard');
    say('response.output_audio_transcript.done', { transcript: 'Both, or only the lawn care?' });
    say('input_audio_buffer.speech_started');
    expect(b.linkedAsks.get('visit').stamp).toBe('used');
    say('input_audio_buffer.speech_stopped');

    // Its words arrive while the caller is already talking over it.
    b.linkedAsks.set('visit', { stamp: 'list', turn: null, at: 'then' });
    say('input_audio_buffer.speech_started');
    say('response.output_audio_transcript.done', { transcript: 'Both, or' });
    expect(b.linkedAsks.get('visit').stamp).toBe('used');
    say('input_audio_buffer.speech_stopped');

    // Played to its end, then answered.
    question('heard');
    say('response.output_audio_transcript.done', { transcript: 'Both, or only the lawn care?' });
    for (const { mark } of twilio.sent.filter((m) => m.event === 'mark')) twilio.emit('message', JSON.stringify({ event: 'mark', mark: { name: mark.name } }));
    say('input_audio_buffer.speech_started');
    expect(b.linkedAsks.get('visit')).toMatchObject({ stamp: 'list', turn: b.callerTurns });
    say('input_audio_buffer.speech_stopped');
    twilio.emit('message', JSON.stringify({ event: 'stop' }));
    await flushMicrotasks();
  });

  test('bridge enforces admission, playback-tracked truncate, token accounting, cancelled/malformed guards, NO auto-hangup on log_callback, and pre-close summary write', async () => {
    const twilioDenied = makeWs();
    mockAdmitReservation.mockResolvedValueOnce(false);
    const { db: dbDenied, ledgerUpdates: ledDenied } = makeMockDb();
    const bDenied = runRealtimeV2Bridge(twilioDenied, { callSid: 'CA-deny' }, { db: () => dbDenied });
    twilioDenied.emit('message', JSON.stringify({ event: 'start', start: { callSid: 'CA-deny', streamSid: 'ST-1' } }));
    await flushMicrotasks();
    expect(await bDenied._finalizing).toMatchObject({ close_state: 'no_action', cost_usd: 0, failed: true });
    expect(ledDenied).toHaveLength(0);

    let nowMs = 1000;
    const events = [];
    const twilio = makeWs();
    twilio.close = jest.fn(() => { events.push('twilio_close'); twilio.readyState = 3; twilio.closed = true; twilio.emit('close'); });
    const oaiWs = makeWs();
    const { db, ledgerUpdates, callUpdates } = makeMockDb('+19415550101', events);
    const b = new RealtimeV2Bridge(twilio, { callSid: 'CA-ok', mode: 'production', sessionKey: 'sk-1', sessionGeneration: 9 }, {
      db: () => db, now: () => nowMs, openaiSocketFactory: () => oaiWs,
    }).start();
    twilio.emit('message', JSON.stringify({ event: 'start', start: { callSid: 'CA-ok', streamSid: 'ST-ok' } }));
    twilio.emit('message', JSON.stringify({ event: 'media', media: { track: 'inbound', payload: 'AQID' } })); // buffered pre-ready
    await flushMicrotasks();
    oaiWs.emit('open');
    oaiWs.emit('message', JSON.stringify({ type: 'session.updated' }));
    expect(oaiWs.sent.some((m) => m.type === 'input_audio_buffer.append' && m.audio === 'AQID')).toBe(true);

    // Playback audio + Twilio mark ack + barge-in sends clear AND conversation.item.truncate at played ms.
    const quietSample = Buffer.alloc(160, linearToMulaw(600)); // 20ms at 8kHz
    oaiWs.emit('message', JSON.stringify({ type: 'response.output_audio.delta', delta: quietSample.toString('base64'), item_id: 'item-a', content_index: 0 }));
    oaiWs.emit('message', JSON.stringify({ type: 'response.output_audio.delta', delta: quietSample.toString('base64'), item_id: 'item-a', content_index: 0 }));
    const marks = twilio.sent.filter((m) => m.event === 'mark');
    const mediaMsg = twilio.sent.find((m) => m.event === 'media');
    expect(mediaMsg.media.payload).not.toBe(quietSample.toString('base64'));
    twilio.emit('message', JSON.stringify({ event: 'mark', mark: { name: marks[0].mark.name } }));
    oaiWs.emit('message', JSON.stringify({ type: 'input_audio_buffer.speech_started' }));
    oaiWs.emit('message', JSON.stringify({ type: 'response.created', response: { id: 'resp-late' } }));
    oaiWs.emit('message', JSON.stringify({ type: 'response.output_audio.delta', delta: quietSample.toString('base64'), item_id: 'item-a', content_index: 0 }));
    oaiWs.emit('message', JSON.stringify({ type: 'response.output_audio.delta', delta: quietSample.toString('base64'), item_id: 'item-late', content_index: 0 }));
    expect(twilio.sent.filter((m) => m.event === 'media')).toHaveLength(2); // late response.created while speaking stays suppressed
    oaiWs.emit('message', JSON.stringify({ type: 'response.done', response: { id: 'resp-late', status: 'cancelled', output: [], usage: { input_tokens: 0, output_tokens: 0 } } }));
    oaiWs.emit('message', JSON.stringify({ type: 'input_audio_buffer.speech_stopped' }));
    expect(twilio.sent.some((m) => m.event === 'clear' && m.streamSid === 'ST-ok')).toBe(true);
    expect(oaiWs.sent.some((m) => m.type === 'conversation.item.truncate' && m.item_id === 'item-a' && m.audio_end_ms === 20)).toBe(true);
    oaiWs.emit('message', JSON.stringify({ type: 'error', error: { code: 'response_cancel_not_active' } }));

    // Cancelled response.done NEVER executes tool call; malformed JSON arguments rejected without calling tool.
    oaiWs.emit('message', JSON.stringify({
      type: 'response.done',
      response: { id: 'resp-can', status: 'cancelled', output: [{ type: 'function_call', call_id: 'c-can', name: 'book_visit', arguments: '{"slot_ref":"S1"}' }], usage: { input_tokens: 100, output_tokens: 0 } },
    }));
    oaiWs.emit('message', JSON.stringify({
      type: 'response.done',
      response: { id: 'resp-bad', status: 'completed', output: [{ type: 'function_call', call_id: 'c-bad', name: 'book_visit', arguments: '{not-json' }], usage: { input_tokens: 100, output_tokens: 0 } },
    }));
    await flushMicrotasks();
    expect(mockExecuteTool).not.toHaveBeenCalled();

    // Completed response executes uncommitted book_visit + log_callback cleanly, holds open, deduplicates response.id & call_id.
    oaiWs.emit('message', JSON.stringify({ type: 'response.output_audio_transcript.done', transcript: 'Let me save a callback for Alice.' }));
    mockExecuteTool.mockImplementationOnce(async () => 'Read back the full street address and ZIP first.');
    mockExecuteTool.mockImplementationOnce(async (_name, _args, ctx) => {
      ctx.markCaptured({ id: 'lead-1' }, { holdOpen: true }); ctx.noteCallSummary('Needs ant treatment Friday'); return 'Callback saved.';
    });
    const donePayload = {
      type: 'response.done',
      response: {
        id: 'resp-ok', status: 'completed',
        output: [
          { type: 'function_call', call_id: 'call-0', name: 'book_visit', arguments: '{"slot_ref":"S1"}' },
          { type: 'function_call', call_id: 'call-1', name: 'log_callback', arguments: '{"call_summary":"Call back"}' },
        ],
        usage: { input_tokens: 1000, output_tokens: 500 },
      },
    };
    oaiWs.emit('message', JSON.stringify(donePayload));
    oaiWs.emit('message', JSON.stringify(donePayload)); // duplicate response.id + call_id ignored
    await flushMicrotasks();
    expect(twilio.closed).toBe(false);
    expect(mockExecuteTool).toHaveBeenCalledTimes(2);
    expect(mockExecuteTool).toHaveBeenCalledWith('log_callback', { call_summary: 'Call back' }, expect.objectContaining({
      attested: true, from: '+19415550101', sandbox: false, practiceLine: false,
    }));
    oaiWs.emit('message', JSON.stringify({ type: 'response.done', response: { id: 'resp-post', status: 'completed', output: [], usage: { input_tokens: 0, output_tokens: 0 } } }));

    // Slot normalization preserves startMinutes + accountCustomerId; revokeAccountSlots strips account ownership.
    const toolCtx = b.buildToolCtx({});
    const sRef = toolCtx.rememberSlot({ date: '2026-12-10', start_time: '09:00:00' }, { lat: 27.4, lng: -82.4, duration: 60, accountCustomerId: 'cust-1' });
    expect(toolCtx.resolveSlotRef(sRef)).toMatchObject({ date: '2026-12-10', startMinutes: 540, accountCustomerId: 'cust-1' });
    toolCtx.revokeAccountSlots();
    expect(toolCtx.resolveSlotRef(sRef).accountCustomerId).toBeUndefined();

    nowMs = 61000;
    twilio.emit('message', JSON.stringify({ event: 'stop' }));
    const summary = await b._finalizing;
    expect(events.indexOf('call_log_update')).toBeLessThan(events.indexOf('twilio_close'));
    const expectedUsd = Number((realtimeResponseCostUsd({ input_tokens: 100, output_tokens: 0 }) * 2 + realtimeResponseCostUsd({ input_tokens: 1000, output_tokens: 500 })).toFixed(4));
    expect(summary).toMatchObject({
      engine: 'realtime_v2', model: OPENAI_VOICE_REALTIME, voice: 'marin', close_state: 'callback_owed',
      turns: 1, usage_seconds: 60, usage_confirmed: true, cost_usd: expectedUsd, audit_violation_count: 0, failed: false,
    });
    expect(ledgerUpdates[0]).toMatchObject({ cost_usd: expectedUsd });
    expect(callUpdates[0].call_outcome.params).toContain('ai_handled');
    expect(callUpdates[0].call_summary).toContain('Needs ant treatment Friday');
    const serializedMeta = JSON.stringify(callUpdates[0]);
    expect(serializedMeta).not.toContain('Alice');
    expect(serializedMeta).not.toContain('9415550101');
  });

  test('enforces in-call budget_cap, startup_timeout failure, unconfirmed mid-response disconnect, silence timer, and in-flight tool close await', async () => {
    // 1. Mid-call budget_cap bounds max_output_tokens, stops before exceeding reserveUsd, and marks unfinished calls failed for voicemail fallback.
    const tCap = makeWs();
    const oCap = makeWs();
    const { db: dbCap, ledgerUpdates: ledCap } = makeMockDb();
    const bCap = new RealtimeV2Bridge(tCap, { callSid: 'CA-cap', reservedUsd: 0.2 }, { db: () => dbCap, openaiSocketFactory: () => oCap }).start();
    tCap.emit('message', JSON.stringify({ event: 'start', start: { callSid: 'CA-cap', streamSid: 'ST-cap' } }));
    await flushMicrotasks();
    oCap.emit('open');
    oCap.emit('message', JSON.stringify({ type: 'session.updated' }));
    expect(oCap.sent[0].session.max_output_tokens).toBeLessThanOrEqual(1200);
    oCap.emit('message', JSON.stringify({ type: 'response.done', response: { id: 'r-big', status: 'completed', output: [], usage: { input_tokens: 3000, output_tokens: 1200 } } }));
    await flushMicrotasks();
    const capSum = await bCap._finalizing;
    expect(capSum.close_reason).toBe('budget_cap');
    expect(capSum.failed).toBe(true);
    expect(ledCap[0].cost_usd).toBeGreaterThan(0.12);
    expect(ledCap[0].cost_usd).toBeLessThanOrEqual(0.2);

    // 1b. Missing/unpriceable usage halts session immediately and retains full reservation.
    const tUn = makeWs(), oUn = makeWs(), { db: dbUn, ledgerUpdates: ledUn } = makeMockDb();
    const bUn = new RealtimeV2Bridge(tUn, { callSid: 'CA-unp' }, { db: () => dbUn, openaiSocketFactory: () => oUn }).start();
    tUn.emit('message', JSON.stringify({ event: 'start', start: { callSid: 'CA-unp', streamSid: 'ST-unp' } }));
    await flushMicrotasks();
    oUn.emit('open'); oUn.emit('message', JSON.stringify({ type: 'session.updated' }));
    oUn.emit('message', JSON.stringify({ type: 'response.done', response: { id: 'r-null', status: 'completed', output: [], usage: null } }));
    await flushMicrotasks();
    const unSum = await bUn._finalizing;
    expect(unSum).toMatchObject({ close_reason: 'unpriceable_usage', failed: true, usage_confirmed: false });
    expect(unSum.cost_usd).toBeUndefined();
    expect(ledUn).toHaveLength(0);

    // 1b-2. Unpriced model refuses session open before connecting; incomplete response gets one bounded retry before fallback.
    const tBadM = makeWs(), { db: dbBadM } = makeMockDb();
    const bBadM = new RealtimeV2Bridge(tBadM, { callSid: 'CA-bm', model: 'unpriced-x' }, { db: () => dbBadM }).start();
    tBadM.emit('message', JSON.stringify({ event: 'start', start: { callSid: 'CA-bm', streamSid: 'ST-bm' } }));
    await flushMicrotasks();
    expect(await bBadM._finalizing).toMatchObject({ close_reason: 'unpriced_model', failed: true });

    const tInc = makeWs(), oInc = makeWs(), { db: dbInc } = makeMockDb();
    const bInc = new RealtimeV2Bridge(tInc, { callSid: 'CA-inc' }, { db: () => dbInc, openaiSocketFactory: () => oInc }).start();
    tInc.emit('message', JSON.stringify({ event: 'start', start: { callSid: 'CA-inc', streamSid: 'ST-inc' } }));
    await flushMicrotasks();
    oInc.emit('open'); oInc.emit('message', JSON.stringify({ type: 'session.updated' }));
    const beforeInc = oInc.sent.length;
    oInc.emit('message', JSON.stringify({ type: 'response.done', response: { id: 'r-i1', status: 'incomplete', output: [], usage: { input_tokens: 100, output_tokens: 1200 } } }));
    await flushMicrotasks();
    expect(oInc.sent.length).toBe(beforeInc + 1); // 1 bounded retry
    oInc.emit('message', JSON.stringify({ type: 'response.done', response: { id: 'r-i2', status: 'incomplete', output: [], usage: { input_tokens: 100, output_tokens: 1200 } } }));
    await flushMicrotasks();
    expect(await bInc._finalizing).toMatchObject({ close_reason: 'response_incomplete', failed: true });

    // 1c. Speech suspends silence timer and coordinates queued slow-tool response continuation.
    let resolveSlowTool;
    mockExecuteTool.mockImplementationOnce(() => new Promise((r) => { resolveSlowTool = () => r('Done.'); }));
    const tVad = makeWs(), oVad = makeWs(), { db: dbVad } = makeMockDb();
    const bVad = new RealtimeV2Bridge(tVad, { callSid: 'CA-vad', mode: 'production' }, { db: () => dbVad, openaiSocketFactory: () => oVad }).start();
    tVad.emit('message', JSON.stringify({ event: 'start', start: { callSid: 'CA-vad', streamSid: 'ST-vad' } }));
    await flushMicrotasks();
    oVad.emit('open'); oVad.emit('message', JSON.stringify({ type: 'session.updated' }));
    oVad.emit('message', JSON.stringify({ type: 'input_audio_buffer.speech_started' }));
    jest.advanceTimersByTime(SILENCE_TIMEOUT_MS + 5000);
    expect(bVad._finalizing).toBeNull();
    oVad.emit('message', JSON.stringify({
      type: 'response.done',
      response: { id: 'r-tool', status: 'completed', output: [{ type: 'function_call', call_id: 'c-slow', name: 'get_pricing', arguments: '{}' }], usage: { input_tokens: 200, output_tokens: 100 } },
    }));
    await flushMicrotasks();
    const reqCountWhileSpeaking = oVad.sent.filter((m) => m.type === 'response.create').length;
    resolveSlowTool();
    await flushMicrotasks();
    expect(oVad.sent.filter((m) => m.type === 'response.create').length).toBe(reqCountWhileSpeaking);
    oVad.emit('message', JSON.stringify({ type: 'input_audio_buffer.speech_stopped' }));
    await flushMicrotasks();
    expect(oVad.sent.filter((m) => m.type === 'response.create').length).toBe(reqCountWhileSpeaking + 1);
    tVad.emit('message', JSON.stringify({ event: 'stop' }));
    await flushMicrotasks();
    expect(await bVad._finalizing).toMatchObject({ close_state: 'no_action', failed: false });

    // 1d. Unrelated failed provider response marks failed=true immediately; pre-ready stop never stamps ai_handled; duplicate response.done preserves newer in-flight id.
    const tFail = makeWs(), oFail = makeWs(), { db: dbFail, callUpdates: cuFail } = makeMockDb();
    const bFail = new RealtimeV2Bridge(tFail, { callSid: 'CA-fail', mode: 'production' }, { db: () => dbFail, openaiSocketFactory: () => oFail }).start();
    tFail.emit('message', JSON.stringify({ event: 'start', start: { callSid: 'CA-fail', streamSid: 'ST-f' } }));
    await flushMicrotasks();
    oFail.emit('open'); oFail.emit('message', JSON.stringify({ type: 'session.updated' }));
    oFail.emit('message', JSON.stringify({ type: 'response.done', response: { id: 'r-fail', status: 'failed', output: [], usage: { input_tokens: 100, output_tokens: 0 } } }));
    await flushMicrotasks();
    expect(await bFail._finalizing).toMatchObject({ close_reason: 'response_failed', failed: true });
    expect(cuFail[0].call_outcome).toBeUndefined();

    const tPre = makeWs(), { db: dbPre, callUpdates: cuPre } = makeMockDb();
    const bPre = new RealtimeV2Bridge(tPre, { callSid: 'CA-pre', mode: 'production' }, { db: () => dbPre }).start();
    tPre.emit('message', JSON.stringify({ event: 'start', start: { callSid: 'CA-pre', streamSid: 'ST-pre' } }));
    tPre.emit('message', JSON.stringify({ event: 'stop' }));
    await bPre._finalizing;
    expect(cuPre[0].call_outcome).toBeUndefined();

    const tDup = makeWs(), oDup = makeWs(), { db: dbDup } = makeMockDb();
    const bDup = new RealtimeV2Bridge(tDup, { callSid: 'CA-dup', reservedUsd: 0.1 }, { db: () => dbDup, openaiSocketFactory: () => oDup }).start();
    tDup.emit('message', JSON.stringify({ event: 'start', start: { callSid: 'CA-dup', streamSid: 'ST-dup' } }));
    await flushMicrotasks();
    oDup.emit('open'); oDup.emit('message', JSON.stringify({ type: 'session.updated' }));
    oDup.emit('message', JSON.stringify({ type: 'response.created', response: { id: 'r-1' } }));
    oDup.emit('message', JSON.stringify({ type: 'response.done', response: { id: 'r-1', status: 'completed', output: [], usage: { input_tokens: 100, output_tokens: 0 } } }));
    oDup.emit('message', JSON.stringify({ type: 'response.created', response: { id: 'r-2' } }));
    oDup.emit('message', JSON.stringify({ type: 'response.done', response: { id: 'r-1', status: 'completed', output: [], usage: { input_tokens: 100, output_tokens: 0 } } }));
    expect(bDup.hasInFlightResponse).toBe(true);
    bDup.spentTenThousandths = 1000; // exhaust budget -> say() must skip
    bDup.buildToolCtx({}).say('Transferring.');
    expect(oDup.sent.some((m) => m.response?.tool_choice === 'none')).toBe(false);
    tDup.emit('message', JSON.stringify({ event: 'stop' }));
    await bDup._finalizing;

    // 2. Startup timeout before session_ready marks failed=true for voicemail fallback.
    const tStart = makeWs();
    const oStart = makeWs();
    const { db: dbStart } = makeMockDb();
    const bStart = new RealtimeV2Bridge(tStart, { callSid: 'CA-start' }, { db: () => dbStart, openaiSocketFactory: () => oStart }).start();
    tStart.emit('message', JSON.stringify({ event: 'start', start: { callSid: 'CA-start', streamSid: 'ST-st' } }));
    await flushMicrotasks();
    oStart.emit('open');
    jest.advanceTimersByTime(STARTUP_DEADLINE_MS);
    await flushMicrotasks();
    const stSum = await bStart._finalizing;
    expect(stSum.close_reason).toBe('startup_timeout');
    expect(stSum.failed).toBe(true);

    // 3. Mid-response disconnect preserves reservation; raw silence frames do not reset 45s silence timer.
    const tDrop = makeWs();
    const oDrop = makeWs();
    const { db: dbDrop, ledgerUpdates: ledDrop } = makeMockDb();
    const bDrop = new RealtimeV2Bridge(tDrop, { callSid: 'CA-drop' }, { db: () => dbDrop, openaiSocketFactory: () => oDrop, disconnectFallbackMs: 2500 }).start();
    tDrop.emit('message', JSON.stringify({ event: 'start', start: { callSid: 'CA-drop', streamSid: 'ST-drop' } }));
    await flushMicrotasks();
    oDrop.emit('open');
    oDrop.emit('message', JSON.stringify({ type: 'session.updated' }));
    oDrop.emit('message', JSON.stringify({ type: 'response.created', response: { id: 'r-open' } }));
    oDrop.emit('close');
    jest.advanceTimersByTime(2500);
    await flushMicrotasks();
    const dropSummary = await bDrop._finalizing;
    expect(dropSummary.failed).toBe(true);
    expect(dropSummary.cost_usd).toBeUndefined();
    expect(ledDrop).toHaveLength(0);

    // 4. Hangup while book_visit write is in-flight waits cleanly, skips queued second tool, and bounds stalled ledger close.
    let finishBook;
    const callsFly = [];
    mockExecuteTool.mockImplementationOnce((n, _a, ctx) => { callsFly.push(n); return new Promise((r) => { finishBook = () => { ctx.markBookingRequested('call-1', { confirmed: true }); r('Confirmed.'); }; }); });
    mockExecuteTool.mockImplementationOnce(async (n) => { callsFly.push(n); return 'Should skip'; });
    const tFly = makeWs(), oFly = makeWs(), { db: dbFlyRaw } = makeMockDb();
    const dbStalled = (table) => (table === 'voice_gpt_live_ledger' ? { where: () => ({ update: () => new Promise(() => {}) }) } : dbFlyRaw(table));
    dbStalled.raw = dbFlyRaw.raw;
    const bFly = new RealtimeV2Bridge(tFly, { callSid: 'CA-fly', mode: 'production' }, { db: () => dbStalled, openaiSocketFactory: () => oFly, summaryWriteWaitMs: 25 }).start();
    tFly.emit('message', JSON.stringify({ event: 'start', start: { callSid: 'CA-fly', streamSid: 'ST-fly' } }));
    await flushMicrotasks();
    oFly.emit('open');
    oFly.emit('message', JSON.stringify({ type: 'session.updated' }));
    oFly.emit('message', JSON.stringify({
      type: 'response.done',
      response: { id: 'r-fly', status: 'completed', output: [{ type: 'function_call', call_id: 'cf', name: 'book_visit', arguments: '{"slot_ref":"S1"}' }, { type: 'function_call', call_id: 'cf2', name: 'log_callback', arguments: '{}' }], usage: { input_tokens: 100, output_tokens: 50 } },
    }));
    await flushMicrotasks();
    tFly.emit('message', JSON.stringify({ event: 'stop' }));
    finishBook();
    await flushMicrotasks();
    jest.advanceTimersByTime(30);
    await flushMicrotasks();
    expect((await bFly._finalizing).close_state).toBe('booked');
    expect(callsFly).toEqual(['book_visit']);
    expect(tFly.closed).toBe(true);
    mockExecuteTool.mockReset();
    mockExecuteTool.mockImplementation(async () => 'Tool executed ok.');
    expect(MAX_CALL_MS).toBe(480000);
    expect(SILENCE_TIMEOUT_MS).toBe(45000);
  });

  test('relay-server authorizes & dispatches engine realtime_v2 only when GATE_VOICE_REALTIME_V2 is true, webhook gates keypad 73, and transfer includes owner', async () => {
    const { _test: relayTest } = require('../services/voice-agent/relay-server');
    const webhookRouter = require('../routes/twilio-voice-webhook');
    const stampV2 = { mode: 'sandbox', voice: 'marin', cell: '73', engine: 'realtime_v2', reservedUsd: 0.525, tokenDigest: 'x' };
    expect(relayTest.isLiveUpgradeAuthorized(stampV2, false)).toBe(true);
    expect(relayTest.buildLiveBridgeParams('CA-1', stampV2, 'tok', false)).toMatchObject({ cell: '73', voice: 'marin', engine: 'realtime_v2', reservedUsd: 0.525 });
    expect(webhookRouter._test.gptLiveCellFor('73')).toEqual({ cell: '73', voice: 'marin', engine: 'realtime_v2' });
    process.env.VOICE_SANDBOX_V2_DEFAULT = 'true';
    expect(webhookRouter._test.resolveSandboxAnswerMode({ query: {} })).toEqual({ kind: 'gpt_live', liveCell: { cell: '73', voice: 'marin', engine: 'realtime_v2' } });
    process.env.GATE_VOICE_REALTIME_V2 = 'false';
    expect(relayTest.isLiveUpgradeAuthorized(stampV2, false)).toBe(false);
    expect(webhookRouter._test.gptLiveCellFor('73')).toBeNull();
    expect(webhookRouter._test.resolveSandboxAnswerMode({ query: {} }).liveCell.cell).toBe('71');

    const twilioTx = makeWs();
    const oaiTx = makeWs();
    const { db: dbTx, callUpdates: txUpdates } = makeMockDb('+19415550101');
    const bTx = new RealtimeV2Bridge(twilioTx, { callSid: 'CA-tx', mode: 'production', sessionKey: 'sk-tx', sessionGeneration: 12 }, { db: () => dbTx, openaiSocketFactory: () => oaiTx }).start();
    twilioTx.emit('message', JSON.stringify({ event: 'start', start: { callSid: 'CA-tx', streamSid: 'ST-t' } }));
    await flushMicrotasks();
    oaiTx.emit('open');
    oaiTx.emit('message', JSON.stringify({ type: 'session.updated' }));
    mockExecuteTool.mockImplementationOnce(async (_n, _a, ctx) => {
      ctx.noteLeadId('lead-captured-1');
      expect(ctx.leadId()).toBe('lead-captured-1');
      expect(ctx.handoffFacts()).toMatchObject({ verificationTier: 'full', callerAttested: true, from: '+19415550101', turnCount: 0 });
      ctx.say('One moment, connecting you now.');
      await ctx.writeHandoff({ attempt: 'att-1' });
      await ctx.revertHandoff('att-1');
      ctx.endForTransfer();
      return 'Transferring.';
    });
    oaiTx.emit('message', JSON.stringify({
      type: 'response.done',
      response: { id: 'r-tx', status: 'completed', output: [{ type: 'function_call', call_id: 'c2', name: 'transfer_to_office', arguments: '{}' }], usage: { input_tokens: 100, output_tokens: 50 } },
    }));
    await flushMicrotasks();
    expect(oaiTx.sent.some((m) => m.type === 'response.create' && m.response?.tool_choice === 'none')).toBe(true);
    jest.advanceTimersByTime(2600);
    await flushMicrotasks();
    expect((await bTx._finalizing).close_state).toBe('transferred');
    expect(mockWriteHandoffPacket).toHaveBeenCalledWith(dbTx, expect.objectContaining({ terminal: ['voicemail', 'relay_failed', 'ai_transferred'], fence: expect.any(Function) }));
    expect(mockRevertHandoffPacket).toHaveBeenCalledWith(dbTx, expect.objectContaining({ attempt: 'att-1', fence: expect.any(Function) }));
    expect(txUpdates[0].metadata.params[1]).toContain('"owner":"sk-tx"');
  });
});
