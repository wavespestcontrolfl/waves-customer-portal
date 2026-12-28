/**
 * A chart in the Waves AI answer (make_chart). What must stay true: the numbers go to the screen and never to the model;
 * a technician, a person with the feature off and a direct /execute call get nothing; the feature off leaves the bar as it was.
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';
process.env.ANTHROPIC_API_KEY = 'test-key';
delete process.env.GATE_IB_PLATFORM;

const mockCreate = jest.fn();
const mockRunChart = jest.fn();
const mockEnabled = jest.fn();
jest.mock('@anthropic-ai/sdk', () => jest.fn().mockImplementation(() => ({ messages: { create: (...a) => mockCreate(...a) } })));
jest.mock('../models/db', () => jest.fn(() => ({ insert: jest.fn(async () => undefined) })));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/intelligence-bar/tool-events', () => ({ recordToolEvent: jest.fn() }));
jest.mock('../config/models', () => ({ FLAGSHIP: 'test-model', WORKHORSE: 'test-model', anthropicThinkingAlwaysOn: () => false }));
jest.mock('../services/ai-chart-run', () => ({ runChart: (...a) => mockRunChart(...a), aiChartsEnabled: (...a) => mockEnabled(...a) }));
// The saved task: what checkpoint was given is what a later snapshot shows, as in the real store.
jest.mock('../services/intelligence-bar/tasks', () => {
  const task = { id: 'task-1', session_id: 'session-1', runner_token: 'runner-1', state: 'running', response: null };
  return {
    _task: task, requestStartedAt: () => Date.now(), begin: jest.fn(async () => ({ task, created: true })), get: jest.fn(async () => task),
    checkpoint: jest.fn(async (_id, _actor, update) => { Object.assign(task, update.response && { response: update.response }); }),
    snapshot: jest.fn(async (saved) => ({ ...saved.response, taskId: saved.id })),
  };
});
jest.mock('../services/intelligence-bar/task-context', () => ({
  ...jest.requireActual('../services/intelligence-bar/task-context'), resolve: jest.fn(async () => ({ target: null, targets: [], ambiguous: false })),
}));
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, _res, next) => {
    req.techRole = req.headers.authorization === 'Bearer admin' ? 'admin' : 'technician';
    req.technicianId = `${req.techRole}-1`;
    req.technician = { id: req.technicianId, role: req.techRole };
    next();
  },
  requireTechOrAdmin: (_req, _res, next) => next(),
  requireAdmin: (_req, _res, next) => next(),
}));

const express = require('express');
const router = require('../routes/admin-intelligence-bar');
const registry = require('../services/intelligence-bar/action-registry');

const CHART = { spec: { sql: 'SELECT 1 FROM ai_payments', chartType: 'line', title: 'Mosquito revenue by month', x: 'month', y: ['revenue'], yFormat: 'currency' },
  rows: [{ month: '2026-09-01', revenue: 6100 }], fields: ['month', 'revenue'], more: false };
const call = (whole = true, id = 't1') => ({ type: 'tool_use', id, name: 'make_chart', input: { request: 'Chart mosquito revenue by month', whole_answer: whole } });
const say = (text) => ({ type: 'text', text });

let server;
let base;
beforeAll((done) => {
  const app = express();
  app.use(express.json({ limit: '10mb' }));
  app.use('/ib', router);
  app.use((err, _req, res, _next) => res.status(500).json({ error: err.stack }));
  server = app.listen(0, () => { base = `http://127.0.0.1:${server.address().port}/ib`; done(); });
});
afterAll((done) => { server.close(done); });
beforeEach(() => { mockCreate.mockReset(); mockRunChart.mockReset().mockResolvedValue({ ok: true, chart: CHART }); mockEnabled.mockReset().mockResolvedValue(true); });

const turns = (...all) => all.forEach((content) => mockCreate.mockResolvedValueOnce({ content }));
async function post(path, body, token = 'admin') {
  const res = await fetch(`${base}${path}`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return { status: res.status, body: await res.json() };
}
const ask = (body = {}, token) => post('/query', { prompt: 'Chart mosquito revenue by month', context: 'dashboard', ...body }, token);
const offered = () => mockCreate.mock.calls[0][0].tools.map((t) => t.name);

test('a chart that is the whole answer ends it: one model turn, and the rows go to the screen only', async () => {
  turns([call()]);
  const { status, body } = await ask();
  expect(status).toBe(200);
  expect(mockCreate).toHaveBeenCalledTimes(1);
  expect(body.chart).toEqual({ ...CHART, prompt: 'Chart mosquito revenue by month', alone: true });
  expect(body.response).toBe('Chart: Mosquito revenue by month');
  // What is saved, and what a later question sends back, holds no number.
  expect(JSON.stringify([body.conversationHistory, body.structuredData, body.toolCalls])).not.toMatch(/6100|SELECT/);
});

test('with more to say the model goes on, told that it has no numbers', async () => {
  turns([call(false)], [say('The other thing is done.')]);
  const { body } = await ask();
  expect(body.response).toBe('The other thing is done.');
  expect(body.chart.alone).toBe(false);
  const seen = JSON.stringify(mockCreate.mock.calls[1][0].messages);
  expect(seen).toContain('chart_shown');
  expect(seen).not.toMatch(/6100|ai_payments/);
});

test('no chart, and the reason, when it could not be made', async () => {
  mockRunChart.mockResolvedValue({ ok: false, code: 'chart_not_answerable', message: 'No weather data.' });
  turns([call()], [say('Waves does not keep weather numbers.')]);
  const { body } = await ask();
  expect(body.chart).toBeUndefined();
  expect(body.response).toBe('Waves does not keep weather numbers.');
  expect(JSON.stringify(mockCreate.mock.calls[1][0].messages)).toContain('No weather data.');
});

test('the picture of this question goes with it', async () => {
  turns([call()]);
  const png = Buffer.from('synthetic').toString('base64');
  await ask({ images: [{ mediaType: 'image/png', data: png }] });
  expect(mockRunChart).toHaveBeenCalledWith({ technicianId: 'admin-1', request: 'Chart mosquito revenue by month', images: [{ mimeType: 'image/png', data: png }] });
});

test('one chart per answer', async () => {
  turns([call(false, 'a'), call(false, 'b')], [say('Ask for the other next.')]);
  await ask();
  expect(mockRunChart).toHaveBeenCalledTimes(1);
});

test('the feature off: not offered, refused when called anyway, no chart field', async () => {
  mockEnabled.mockResolvedValue(false);
  turns([call()], [say('I cannot chart.')]);
  const { body } = await ask();
  expect(offered()).not.toContain('make_chart');
  expect(mockRunChart).not.toHaveBeenCalled();
  expect(body).not.toHaveProperty('chart');
});

test('the feature on: offered once on any admin page', async () => {
  for (const context of ['dashboard', 'customers', 'comms']) {
    mockCreate.mockReset();
    turns([say('Hello.')]);
    await ask({ context });
    expect(offered().filter((name) => name === 'make_chart')).toHaveLength(1);
  }
});

test('a technician is refused on every path, whatever the feature says', async () => {
  const executed = await post('/execute', { action: 'make_chart', params: call().input }, 'tech');
  expect(executed.status).toBe(403);
  await ask({}, 'tech');
  expect(mockEnabled).not.toHaveBeenCalled();
  expect(mockRunChart).not.toHaveBeenCalled();
});

test('a direct /execute call makes no chart for an admin either', async () => {
  const { body } = await post('/execute', { action: 'make_chart', params: call().input });
  expect(body.success).toBe(false);
  expect(mockRunChart).not.toHaveBeenCalled();
});

describe('the platform path', () => {
  test('the chart comes with the answer, and the task saved for later has the words without the numbers', async () => {
    process.env.GATE_IB_PLATFORM = 'true';
    try {
      turns([call()]);
      const { body } = await ask({ sessionId: '7e1c2f7a-1111-2222-3333-deadbeef0001' });
      expect(body).toMatchObject({ taskId: 'task-1', response: 'Chart: Mosquito revenue by month', chart: { rows: CHART.rows, alone: true } });
      const saved = require('../services/intelligence-bar/tasks')._task.response;
      expect(saved.response).toBe('Chart: Mosquito revenue by month');
      expect(JSON.stringify(saved)).not.toMatch(/6100|SELECT/);
    } finally { delete process.env.GATE_IB_PLATFORM; }
  });

  const scope = (over = {}) => ({ role: 'admin', context: 'dashboard', charts: true, ...over });
  const lists = (s) => registry.initialTools(s.context, s).some((t) => t.name === 'make_chart');

  test('offered, found and run only for an admin whose charts are on', async () => {
    expect(lists(scope())).toBe(true);
    const off = [scope({ charts: false }), scope({ charts: undefined }), scope({ role: 'technician' }), scope({ context: 'tech' }), scope({ context: 'agent_estimate' })];
    for (const s of off) {
      expect(lists(s)).toBe(false);
      expect(registry.validateInput('make_chart', call().input, s)).toMatchObject({ code: 'permission_denied' });
    }
    expect(registry.validateInput('make_chart', call().input, scope())).toBeNull();
    expect(JSON.stringify(registry.discover({ query: 'make chart graph' }, scope({ charts: false })))).not.toContain('make_chart');

    const charts = { technicianId: 'admin-1', chart: null, whole: false, images: [] };
    await expect(registry.execute('make_chart', call().input, { role: 'admin', context: 'platform', actionContext: {} })).resolves.toMatchObject({ code: 'permission_denied' });
    await expect(registry.execute('make_chart', call().input, { role: 'admin', context: 'platform', actionContext: { charts } })).resolves.toMatchObject({ status: 'chart_shown' });
    expect(charts.chart.rows).toEqual(CHART.rows);
  });

  test('a read with no data scope, whose words stay out of the logs', () => {
    const { SCOPE_NONE_PII_TOOL_NAMES } = require('../services/intelligence-bar/pii-tools');
    expect(registry.policyErrors).not.toContain('make_chart');
    expect(registry.actions.get('make_chart')).toMatchObject({ kind: 'read', role: 'admin', scope: 'none', approval: null });
    expect(SCOPE_NONE_PII_TOOL_NAMES.has('make_chart')).toBe(true);
  });
});
