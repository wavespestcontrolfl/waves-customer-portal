jest.mock('../models/db', () => {
  const db = jest.fn();
  db.raw = jest.fn((sql) => sql);
  return db;
});
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (_req, _res, next) => next(),
  requireAdmin: (_req, _res, next) => next(),
}));

const db = require('../models/db');
const { getBreaker, resetAllBreakers } = require('../services/intelligence-bar/circuit-breaker');
const llmBreaker = require('../services/llm/circuit-breaker');
const toolHealthRouter = require('../routes/tool-health');

const handler = toolHealthRouter.stack
  .find((l) => l.route && l.route.path === '/' && l.route.methods.get)
  .route.stack.at(-1).handle;

function mockQuery(result, { firstResult } = {}) {
  const qb = {
    where: jest.fn(() => qb),
    whereIn: jest.fn(() => qb),
    select: jest.fn(() => qb),
    count: jest.fn(() => qb),
    avg: jest.fn(() => qb),
    max: jest.fn(() => qb),
    groupBy: jest.fn(() => qb),
    groupByRaw: jest.fn(() => qb),
    whereRaw: jest.fn(() => qb),
    orderBy: jest.fn(() => qb),
    limit: jest.fn(() => qb),
    first: jest.fn(async () => (firstResult !== undefined ? firstResult : result)),
    then: (resolve, reject) => Promise.resolve(result).then(resolve, reject),
    catch: (reject) => Promise.resolve(result).catch(reject),
  };
  return qb;
}

function installHealthDb({
  summary = { total: 0, succeeded: 0, failed: 0, circuit_open_count: 0, avg_duration_ms: null },
  bySource = [],
  byTool = [],
  recentErrors = [],
  pdfRenderer = { succeeded: 0, failed_attempts: 0, terminal_failed: 0, p95_latency_ms: null },
} = {}) {
  const queries = [
    mockQuery(summary, { firstResult: summary }),
    mockQuery(bySource),
    mockQuery(byTool),
    mockQuery(recentErrors),
    mockQuery(pdfRenderer, { firstResult: pdfRenderer }),
  ];
  db.mockImplementation(() => {
    const next = queries.shift();
    if (!next) throw new Error('Unexpected extra DB query');
    return next;
  });
}

async function runGet(query = {}) {
  const req = { query, params: {}, headers: {} };
  const res = {
    statusCode: 200,
    body: null,
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; },
  };
  const next = jest.fn((err) => { throw err; });
  await handler(req, res, next);
  return res;
}

describe('GET /api/admin/tool-health alert & blind-spot hardening', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    resetAllBreakers();
    if (typeof llmBreaker.resetAllCircuitBreakers === 'function') {
      llmBreaker.resetAllCircuitBreakers();
    }
  });

  test('PDF terminal failures raise critical alert & overallStatus even when denominator < 5 and tool calls = 0', async () => {
    installHealthDb({
      pdfRenderer: { succeeded: 1, failed_attempts: 2, terminal_failed: 1, p95_latency_ms: 820 },
    });
    const res = await runGet({ hours: '24' });
    expect(res.statusCode).toBe(200);
    expect(res.body.pdfRenderer.status).toBe('critical');
    expect(res.body.overallStatus).toBe('critical');
    expect(res.body.alerts).toContainEqual(expect.objectContaining({
      severity: 'critical',
      title: 'PDFs are failing',
      detail: '1 of 2 PDFs succeeded (50%) in the last hour.',
    }));
  });

  test('PDF terminal failures at >= 95% success rate still raise a warning alert and degrade overallStatus', async () => {
    installHealthDb({
      summary: { total: 20, succeeded: 20, failed: 0, circuit_open_count: 0, avg_duration_ms: 90 },
      pdfRenderer: { succeeded: 49, failed_attempts: 1, terminal_failed: 1, p95_latency_ms: 500 },
    });
    const res = await runGet({ hours: '24' });
    expect(res.body.pdfRenderer.status).toBe('warning');
    expect(res.body.overallStatus).toBe('warning');
    expect(res.body.alerts).toContainEqual(expect.objectContaining({
      severity: 'warning',
      title: 'Some PDFs failed',
      detail: '1 of 50 PDFs failed in the last hour.',
    }));
  });

  test('active secondary sources (mcp-admin, mcp-knowledge, agent_run, service-report) appear in agent cards and alerts', async () => {
    installHealthDb({
      summary: { total: 20, succeeded: 15, failed: 5, circuit_open_count: 0, avg_duration_ms: 120 },
      bySource: [
        { source: 'mcp-admin', total: 10, failed: 3, avg_duration_ms: 150, last_call_at: '2026-11-29T00:00:00Z' },
        { source: 'mcp-knowledge', total: 4, failed: 0, avg_duration_ms: 60, last_call_at: '2026-11-29T00:00:00Z' },
        { source: 'agent_run', total: 3, failed: 1, avg_duration_ms: 300, last_call_at: '2026-11-29T00:00:00Z' },
        { source: 'service-report', total: 3, failed: 1, avg_duration_ms: 400, last_call_at: '2026-11-29T00:00:00Z' },
      ],
    });
    const res = await runGet({ hours: '24' });
    const sources = res.body.agents.map((a) => a.source);
    expect(sources).toEqual(expect.arrayContaining(['mcp-admin', 'mcp-knowledge', 'agent_run', 'service-report']));
    expect(res.body.agents.find((a) => a.source === 'mcp-admin')).toMatchObject({
      label: 'Admin MCP',
      status: 'critical',
      total: 10,
      failed: 3,
    });
    expect(res.body.alerts).toContainEqual(expect.objectContaining({
      title: 'Admin MCP failing',
      detail: '3/10 calls failed (30%) in the last 24 hours.',
    }));
  });

  test('historical circuit_open events alone raise a warning (not critical) once live circuit breakers have recovered', async () => {
    installHealthDb({
      summary: { total: 100, succeeded: 99, failed: 1, circuit_open_count: 2, avg_duration_ms: 80 },
    });
    const res = await runGet({ hours: '168' });
    expect(res.body.liveCircuitBreakers.anyOpen).toBe(false);
    expect(res.body.summary.liveCircuitOpenCount).toBe(0);
    expect(res.body.overallStatus).toBe('warning');
    expect(res.body.alerts).toContainEqual(expect.objectContaining({
      severity: 'warning',
      title: 'Earlier shut-offs',
      // The period reads the way the page's tabs do (7 days), not as "168h".
      detail: '2 tool calls were refused in the last 7 days. Every tool is back on.',
    }));
  });

  test('a live open circuit breaker raises a critical alert and turns overallStatus critical', async () => {
    const b = getBreaker('send_sms');
    for (let i = 0; i < 5; i += 1) b.recordFailure();
    installHealthDb({
      summary: { total: 100, succeeded: 99, failed: 1, circuit_open_count: 0, avg_duration_ms: 80 },
    });
    const res = await runGet({ hours: '24' });
    expect(res.body.liveCircuitBreakers.anyOpen).toBe(true);
    expect(res.body.liveCircuitBreakers.openNames).toContain('send_sms');
    expect(res.body.summary.liveCircuitOpenCount).toBe(1);
    expect(res.body.overallStatus).toBe('critical');
    expect(res.body.alerts).toContainEqual(expect.objectContaining({
      severity: 'critical',
      title: 'A tool is shut off',
      detail: expect.stringMatching(/^Shut off now: .*send_sms/),
    }));
  });
});
