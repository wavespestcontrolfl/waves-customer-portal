/**
 * Route regression test for resuming legacy GATE_IB_TOOL_SEARCH checkpoints
 * after GATE_IB_TOOL_SEARCH removal: saved search blocks are stripped, allowed
 * searched tools reload, and an owner-only tool is neither reloaded nor callable
 * if the resuming login lacks full access.
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';
process.env.ANTHROPIC_API_KEY = 'test-key';
process.env.GATE_IB_PLATFORM = 'true';

const mockMessagesCreate = jest.fn();

jest.mock('@anthropic-ai/sdk', () => jest.fn().mockImplementation(() => ({
  messages: { create: (...args) => mockMessagesCreate(...args) },
})));
jest.mock('../models/db', () => jest.fn(() => ({ insert: jest.fn(async () => undefined) })));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/intelligence-bar/circuit-breaker', () => ({
  getBreaker: jest.fn(() => ({
    isTripped: jest.fn(() => false),
    fastFailResult: jest.fn(),
    recordFailure: jest.fn(),
    recordSuccess: jest.fn(),
  })),
}));
jest.mock('../services/intelligence-bar/tool-events', () => ({ recordToolEvent: jest.fn() }));
jest.mock('../services/intelligence-bar/tasks', () => {
  const actual = jest.requireActual('../services/intelligence-bar/tasks');
  return {
    begin: jest.fn(async () => ({ task: { id: 'task-1', state: 'running', checkpoint: [] }, created: true })),
    checkpoint: jest.fn(async () => undefined),
    claimResume: jest.fn(),
    get: jest.fn(),
    list: jest.fn(),
    snapshot: jest.fn(async () => ({ state: 'done' })),
    requestStartedAt: jest.fn(() => new Date()),
    purgeExpiredTasks: jest.fn(),
    stripLegacySearchBlocks: actual.stripLegacySearchBlocks,
    legacySearchReferencedNames: actual.legacySearchReferencedNames,
  };
});
jest.mock('../services/intelligence-bar/task-context', () => ({
  resolve: jest.fn(async () => ({ target: null, targets: [] })),
  prepareReadInput: jest.fn(async (input) => ({ input })),
}));
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, res, next) => {
    const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    const users = {
      owner: { id: 'admin-1', role: 'admin', email: 'contact@wavespestcontrol.com' },
      otheradmin: { id: 'admin-2', role: 'admin', email: 'office@example.test' },
    };
    const user = users[token];
    if (!user) return res.status(401).json({ error: 'Admin authentication required' });
    req.technician = user;
    req.technicianId = user.id;
    req.techRole = user.role;
    return next();
  },
  requireTechOrAdmin: (req, res, next) => (req.techRole ? next() : res.status(403).json({ error: 'Staff access required' })),
  requireAdmin: (req, res, next) => next(),
}));

const express = require('express');
const intelligenceRouter = require('../routes/admin-intelligence-bar');
const IbTasks = require('../services/intelligence-bar/tasks');

const names = (list) => list.map((t) => t.name);
const SESSION = '7e1c2f7a-1111-2222-3333-deadbeef0008';
const TASK_ID = '7e1c2f7a-1111-2222-3333-deadbeef0009';
const RESUME_PATH = `/tasks/${TASK_ID}/resume`;

function taskWith(checkpoint) {
  return {
    id: TASK_ID,
    state: 'awaiting_approval',
    session_id: SESSION,
    request_key: 'resume-key-0002',
    runner_token: '7e1c2f7a-1111-2222-3333-deadbeef0007',
    request: { prompt: 'look up the numbers', context: 'dashboard', pageData: {} },
    checkpoint: JSON.parse(JSON.stringify(checkpoint)),
    target: null,
    response: null,
  };
}

function resumeWith(checkpoint) {
  const row = taskWith(checkpoint);
  IbTasks.claimResume.mockReset();
  IbTasks.claimResume.mockResolvedValue({ task: row, receipts: [{ tool: 'block_sender', outcome: 'completed' }] });
  IbTasks.get.mockReset();
  IbTasks.get.mockResolvedValue(row);
}

async function resumeAs(token, turns = [{ content: [{ type: 'text', text: 'ok' }], usage: {} }]) {
  const app = express();
  app.use(express.json());
  app.use('/admin/intelligence-bar', intelligenceRouter);
  app.use((err, _req, res, _next) => res.status(err.status || 500).json({ error: err.message }));
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  try {
    mockMessagesCreate.mockReset();
    IbTasks.checkpoint.mockClear();
    for (const turn of turns) mockMessagesCreate.mockResolvedValueOnce(turn);
    const res = await fetch(`http://127.0.0.1:${server.address().port}/admin/intelligence-bar${RESUME_PATH}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ session_id: SESSION }),
    });
    const body = await res.json();
    expect({ status: res.status, error: body.error }).toEqual({ status: 200, error: undefined });
    return { body, requests: mockMessagesCreate.mock.calls.map(([request]) => request) };
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

const searchUse = (id) => ({ type: 'server_tool_use', id, name: 'tool_search_tool_bm25', input: { query: 'sentry' } });
const searchResult = (id, toolNames = []) => ({
  type: 'tool_search_tool_result',
  tool_use_id: id,
  content: { type: 'tool_search_tool_search_result', tool_references: toolNames.map((tool_name) => ({ type: 'tool_reference', tool_name })) },
});

const hasToolAddition = (request, toolName) => (request.messages || []).some((m) =>
  m.role === 'system' && Array.isArray(m.content) && m.content.some((b) => b.type === 'tool_addition' && b.tool?.definition?.name === toolName));

describe('legacy search checkpoint resume route authorization', () => {
  test('owner resumes cleanly with saved searched tools and no search blocks sent', async () => {
    resumeWith([
      { role: 'user', content: 'review stats' },
      { role: 'assistant', content: [searchUse('srvtoolu_1'), searchResult('srvtoolu_1', ['get_review_stats'])] },
    ]);
    const { requests } = await resumeAs('owner');
    expect(JSON.stringify(requests[0].messages)).not.toContain('server_tool_use');
    expect(JSON.stringify(requests[0].messages)).not.toContain('tool_search_tool_result');
    expect(names(requests[0].tools).includes('get_review_stats') || hasToolAddition(requests[0], 'get_review_stats')).toBe(true);
    expect(requests[0].tools.some((t) => t.defer_loading)).toBe(false);
  });

  test('a login that lost full access resumes on ordinary tools and calling an owner-only tool is refused', async () => {
    resumeWith([
      { role: 'user', content: 'resolve that issue' },
      {
        role: 'assistant',
        content: [
          searchUse('srvtoolu_o'),
          searchResult('srvtoolu_o', ['resolve_sentry_issue']),
          { type: 'tool_use', id: 'toolu_o', name: 'resolve_sentry_issue', input: { issue_short_id: 'WAVES-PORTAL-1A' } },
        ],
      },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_o', content: '{"status":"pending_confirmation"}' }] },
    ]);
    const turns = [
      { content: [{ type: 'tool_use', id: 'toolu_o2', name: 'resolve_sentry_issue', input: { issue_short_id: 'WAVES-PORTAL-1A' } }], usage: {}, stop_reason: 'tool_use' },
      { content: [{ type: 'text', text: 'Cannot do that.' }], usage: {} },
    ];
    const { requests } = await resumeAs('otheradmin', turns);
    expect(names(requests[0].tools)).not.toContain('resolve_sentry_issue');
    expect(hasToolAddition(requests[0], 'resolve_sentry_issue')).toBe(false);
    const lastMsgs = requests[1].messages[requests[1].messages.length - 1].content;
    const refusal = (Array.isArray(lastMsgs) ? lastMsgs : []).find((b) => b.type === 'tool_result' && b.tool_use_id === 'toolu_o2');
    expect(refusal.is_error).toBe(true);
    expect(refusal.content).toMatch(/permission_denied|capability_not_loaded/);
  });
});
