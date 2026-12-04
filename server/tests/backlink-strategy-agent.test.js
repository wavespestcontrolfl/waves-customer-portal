const mockRecordSessionUsage = jest.fn();
const mockStopAbandonedSession = jest.fn();
const mockExecuteBacklinkTool = jest.fn();

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/seo/backlink-strategy-tools', () => ({ executeBacklinkTool: (...a) => mockExecuteBacklinkTool(...a) }));
jest.mock('../services/seo/backlink-strategy-agent-config', () => ({
  BACKLINK_STRATEGY_AGENT_CONFIG: { model: 'claude-sonnet-5-5' },
}));
jest.mock('../services/llm-dispatch-metrics', () => ({ recordSessionUsage: (...a) => mockRecordSessionUsage(...a) }));
jest.mock('../services/agent-control/session-guard', () => {
  const actual = jest.requireActual('../services/agent-control/session-guard');
  return { ...actual, stopAbandonedSession: (...a) => mockStopAbandonedSession(...a) };
});

const { _test } = require('../services/seo/backlink-strategy-agent');

const ORIGINAL_ENV = { ...process.env };
const ORIGINAL_FETCH = global.fetch;

function sseStreamBody(frames) {
  const enc = new TextEncoder();
  const chunks = frames.map(({ event, data }) => enc.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
  return {
    getReader: () => ({
      read: async () => (chunks.length ? { done: false, value: chunks.shift() } : { done: true }),
    }),
  };
}

function loadAgent() {
  let mod;
  jest.isolateModules(() => {
    mod = require('../services/seo/backlink-strategy-agent');
  });
  return mod;
}

describe('backlink strategy managed agent session payload', () => {
  test('uses the current Anthropic sessions agent field', () => {
    expect(_test.buildSessionCreateBody('agent_123', 'env_456')).toEqual({
      agent: 'agent_123',
      environment_id: 'env_456',
    });
    expect(_test.buildSessionCreateBody('agent_123', 'env_456')).not.toHaveProperty('agent_id');
  });

  test('wraps initial messages in the current sessions events schema', () => {
    expect(_test.buildUserMessageEvent('run strategy')).toEqual({
      type: 'user.message',
      content: [{ type: 'text', text: 'run strategy' }],
    });
  });

  test('builds custom tool result events for managed-agent custom tools', () => {
    expect(_test.buildToolResultEvent('toolu_123', { added: 2 })).toEqual({
      type: 'user.custom_tool_result',
      custom_tool_use_id: 'toolu_123',
      content: [{ type: 'text', text: JSON.stringify({ added: 2 }) }],
    });
  });

  test('reads tool use ids from all managed-agent event shapes', () => {
    expect(_test.toolUseIdFromEvent({ id: 'id_1' })).toBe('id_1');
    expect(_test.toolUseIdFromEvent({ custom_tool_use_id: 'custom_1' })).toBe('custom_1');
    expect(_test.toolUseIdFromEvent({ tool_use_id: 'legacy_1' })).toBe('legacy_1');
  });

  test('normalizes string and object stop reasons', () => {
    expect(_test.stopReasonFromEvent({ stop_reason: 'end_turn' })).toEqual({ type: 'end_turn' });
    expect(_test.stopReasonFromEvent({ stop_reason: { type: 'requires_action', event_ids: ['evt_1'] } })).toEqual({
      type: 'requires_action',
      event_ids: ['evt_1'],
    });
  });
});

describe('backlink strategy managed agent session execution', () => {
  beforeEach(() => {
    jest.resetModules();
    mockRecordSessionUsage.mockReset();
    mockRecordSessionUsage.mockResolvedValue(null);
    mockStopAbandonedSession.mockReset();
    mockStopAbandonedSession.mockResolvedValue(null);
    mockExecuteBacklinkTool.mockReset();
    process.env = {
      ...ORIGINAL_ENV,
      ANTHROPIC_API_KEY: 'test-key',
      BACKLINK_STRATEGY_AGENT_ID: 'agent_bl_1',
      BACKLINK_STRATEGY_AGENT_ENVIRONMENT_ID: 'env_bl_1',
    };
  });

  afterAll(() => {
    process.env = ORIGINAL_ENV;
    global.fetch = ORIGINAL_FETCH;
  });

  it('opens /events/stream before kickoff POST /events and processes data.type frames', async () => {
    const callOrder = [];
    mockExecuteBacklinkTool.mockResolvedValue({ added: 3 });
    global.fetch = jest.fn(async (url, opts = {}) => {
      const target = String(url);
      const method = opts.method || 'GET';
      callOrder.push(`${method} ${target}`);
      if (target.endsWith('/agents/agent_bl_1')) {
        return { ok: true, status: 200, json: async () => ({ id: 'agent_bl_1', tools: [{ name: 'list_prospects' }, { name: 'create_link_prospects' }] }) };
      }
      if (method === 'POST' && target.endsWith('/sessions')) {
        return { ok: true, status: 200, json: async () => ({ id: 'sess-bl-1' }) };
      }
      if (target.endsWith('/sessions/sess-bl-1/events/stream')) {
        return {
          ok: true,
          status: 200,
          body: sseStreamBody([
            { event: 'message', data: { type: 'agent.custom_tool_use', id: 'evt_tool_1', name: 'create_link_prospects', input: { count: 3 } } },
            { event: 'message', data: { type: 'session.status_idle', stop_reason: { type: 'requires_action', event_ids: ['evt_tool_1'] } } },
            { event: 'message', data: { type: 'agent.message', content: [{ type: 'text', text: 'Strategy complete: 3 added.' }] } },
            { event: 'message', data: { type: 'session.status_idle', stop_reason: { type: 'end_turn' } } },
          ]),
        };
      }
      if (method === 'POST' && target.endsWith('/sessions/sess-bl-1/events')) {
        return { ok: true, status: 200, json: async () => ({}) };
      }
      throw new Error(`unexpected fetch ${method} ${target}`);
    });

    const agent = loadAgent();
    const result = await agent.run({ skipScan: true, skipLLM: true });

    const streamIdx = callOrder.findIndex((c) => c.includes('/sessions/sess-bl-1/events/stream'));
    const kickoffIdx = callOrder.findIndex((c) => c === 'POST https://api.anthropic.com/v1/sessions/sess-bl-1/events');
    expect(streamIdx).toBeGreaterThan(-1);
    expect(kickoffIdx).toBeGreaterThan(streamIdx);
    expect(mockExecuteBacklinkTool).toHaveBeenCalledWith('create_link_prospects', { count: 3 });
    expect(result).toMatchObject({
      sessionId: 'sess-bl-1',
      targetsAdded: 3,
      report: 'Strategy complete: 3 added.',
    });
    expect(mockStopAbandonedSession).not.toHaveBeenCalled();
    expect(mockRecordSessionUsage).toHaveBeenCalledWith(expect.objectContaining({
      laneId: 'agent_backlink',
      sessionId: 'sess-bl-1',
      failure: null,
    }));
  });

  it('aborts with session_timeout, calls stopAbandonedSession, and records failure in ledger on deadline', async () => {
    process.env.BACKLINK_AGENT_TIMEOUT_MS = '25';
    global.fetch = jest.fn(async (url, opts = {}) => {
      const target = String(url);
      const method = opts.method || 'GET';
      if (target.endsWith('/agents/agent_bl_1')) {
        return { ok: true, status: 200, json: async () => ({ id: 'agent_bl_1', tools: [{ name: 'list_prospects' }, { name: 'create_link_prospects' }] }) };
      }
      if (method === 'POST' && target.endsWith('/sessions')) {
        return { ok: true, status: 200, json: async () => ({ id: 'sess-bl-timeout' }) };
      }
      if (target.endsWith('/sessions/sess-bl-timeout/events/stream')) {
        return new Promise((_, reject) => {
          opts.signal.addEventListener('abort', () => {
            reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
          }, { once: true });
        });
      }
      throw new Error(`unexpected fetch ${method} ${target}`);
    });

    const agent = loadAgent();
    await expect(agent.run()).rejects.toMatchObject({ code: 'session_timeout' });

    expect(mockStopAbandonedSession).toHaveBeenCalledWith(expect.objectContaining({
      laneId: 'agent_backlink',
      sessionId: 'sess-bl-timeout',
      failure: expect.objectContaining({ code: 'session_timeout' }),
    }));
    expect(mockRecordSessionUsage).toHaveBeenCalledWith(expect.objectContaining({
      laneId: 'agent_backlink',
      sessionId: 'sess-bl-timeout',
      failure: expect.objectContaining({ code: 'session_timeout' }),
    }));
  });
});
