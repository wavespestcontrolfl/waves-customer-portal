jest.mock('../models/db', () => jest.fn());
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, _res, next) => { req.technician = { first_name: 'Ava' }; req.technicianId = 'admin-1'; next(); },
  requireTechOrAdmin: (_req, _res, next) => next(),
  requireAdmin: (_req, _res, next) => next(),
}));
const mockAnswersBetween = jest.fn(async () => []);
jest.mock('../services/speed-to-lead', () => ({ ...jest.requireActual('../services/speed-to-lead'), answersBetween: (...args) => mockAnswersBetween(...args) }));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../routes/admin-ads', () => ({ capitalAllocationFor: jest.fn(async () => ({ headline: { blendedCac: null } })) }));
jest.mock('../services/lead-attribution', () => ({
  calculateAllSourceROI: jest.fn(async () => []),
  logFirstResponse: jest.fn(),
  markConverted: jest.fn(),
}));

const express = require('express');
const db = require('../models/db');
const leadsRouter = require('../routes/admin-leads');

function appServer(router = leadsRouter) {
  const app = express();
  app.use(express.json());
  app.use('/admin/leads', router);
  app.use((err, _req, res, _next) => res.status(err.status || 500).json({ error: err.message }));
  const server = app.listen(0);
  return { server, baseUrl: `http://127.0.0.1:${server.address().port}` };
}

// Chainable knex mock that distinguishes the two db('leads') chains the overview runs: the month cohort and the
// open-backlog query (has where('status','new')), both awaited arrays. `raw` serves the backlog's internal-test-name
// exclusion (lead-waiting-queue.js).
function mockLeadsDb({ monthLeads, openLeads }, captured = {}, dbFn = db) {
  dbFn.raw = (sql) => ({ sql });
  dbFn.mockImplementation(() => {
    const calls = [];
    const builder = {
      where(...a) { calls.push(['where', a[0], a[1], a[2]]); return builder; },
      whereNull(...a) { calls.push(['whereNull', ...a]); return builder; },
      whereNotIn(...a) { calls.push(['whereNotIn', ...a]); return builder; },
      modify(fn) { fn(builder); return builder; },
      whereNotNull(...a) { calls.push(['whereNotNull', ...a]); return builder; },
      whereRaw(...a) { calls.push(['whereRaw', ...a]); return builder; },
      then(resolve, reject) {
        const isOpen = calls.some((c) => c[0] === 'where' && c[1] === 'status' && c[2] === 'new');
        if (isOpen) captured.openWheres = calls.slice(); // Speed-to-Lead backlog query
        return Promise.resolve(isOpen ? openLeads : monthLeads).then(resolve, reject);
      },
    };
    return builder;
  });
  return captured;
}

describe('GET /admin/leads/analytics/overview — response-time headline', () => {
  beforeEach(() => jest.clearAllMocks());

  test('headline is the MEDIAN of the first answers on record, never the stamp; the mean and the last 7 days come beside it', async () => {
    mockLeadsDb({ monthLeads: [{ status: 'new', response_time_minutes: 1 }], openLeads: [] });
    const answered = (minutes, daysAgo = 1) => ({ minutes, live: false, at: Date.now() - daysAgo * 86400000 });
    // Answered in [10,20,30,40,5000]: median 30, mean 1020. One late reply must not set the headline; a live
    // call (0) and a person nobody answered are in neither.
    mockAnswersBetween
      .mockResolvedValueOnce([10, 20, 30, 40, 5000].map((m) => answered(m)).concat({ minutes: 0, live: true, at: Date.now() }, { minutes: null, live: false, at: null }))
      .mockResolvedValueOnce([answered(5), answered(15), answered(900, 20)]);

    const { server, baseUrl } = appServer();
    try {
      const res = await fetch(`${baseUrl}/admin/leads/analytics/overview`);
      expect(await res.json()).toMatchObject({ medianResponseTime: 30, avgResponseTime: 1020, recentMedianResponseTime: 10 });
      // Someone who asked months ago and was answered this week counts, so it reads back to the start of the count.
      expect(mockAnswersBetween.mock.calls.at(-1)[0].toISOString().slice(0, 10)).toBe('2026-07-01');
    } finally {
      await new Promise((r) => server.close(r));
    }
  });

  test('null response-time metrics when no lead has been responded to', async () => {
    mockLeadsDb({
      monthLeads: [{ status: 'new', response_time_minutes: null }],
      openLeads: [{ status: 'new', first_contact_at: new Date().toISOString() }],
    });

    const { server, baseUrl } = appServer();
    try {
      const res = await fetch(`${baseUrl}/admin/leads/analytics/overview`);
      const body = await res.json();
      expect(body.medianResponseTime).toBeNull();
      expect(body.avgResponseTime).toBeNull();
      expect(body.recentMedianResponseTime).toBeNull();
    } finally {
      await new Promise((r) => server.close(r));
    }
  });

  test('Speed-to-Lead is floored at the fresh-start baseline (default 2026-07-01) and the date is exposed', async () => {
    const captured = mockLeadsDb({
      monthLeads: [{ status: 'new', response_time_minutes: null }],
      openLeads: [{ status: 'new', first_contact_at: new Date().toISOString() }],
    }, {});

    const { server, baseUrl } = appServer();
    try {
      const res = await fetch(`${baseUrl}/admin/leads/analytics/overview`);
      const body = await res.json();
      // Baseline date is exposed for the UI (ET 2026-07-01).
      expect(body.speedToLeadSince).toContain('2026-07-01');
      // The open-backlog query floors first_contact_at a week before the exposed
      // date: a restart drops nobody who still waits.
      const floor = captured.openWheres.find(
        (c) => c[0] === 'where' && c[1] === 'first_contact_at' && c[2] === '>=',
      );
      expect(floor).toBeTruthy();
      expect(Date.parse(body.speedToLeadSince) - new Date(floor[3])).toBe(7 * 86400000);
      // Internal / test leads never count, as on the dashboard's waiting queue.
      const testNames = captured.openWheres.find((c) => c[0] === 'whereNotIn');
      expect(testNames?.[1]?.sql).toMatch(/first_name.*last_name/);
    } finally {
      await new Promise((r) => server.close(r));
    }
  });

  test('a typoed / non-existent fresh-start env (Feb 30) fails open — no floor, null date', async () => {
    // Date.UTC rolls 2026-02-30 over to Mar 2; without the round-trip guard the
    // gauge would silently apply a wrong March cutoff. It must fail open instead.
    const prev = process.env.SPEED_TO_LEAD_FRESH_START;
    process.env.SPEED_TO_LEAD_FRESH_START = '2026-02-30';
    let freshDb;
    let freshRouter;
    jest.isolateModules(() => {
      freshDb = require('../models/db');
      freshRouter = require('../routes/admin-leads');
    });

    const captured = mockLeadsDb({
      monthLeads: [{ status: 'new', response_time_minutes: null }],
      openLeads: [{ status: 'new', first_contact_at: new Date().toISOString() }],
    }, {}, freshDb);

    const { server, baseUrl } = appServer(freshRouter);
    try {
      const res = await fetch(`${baseUrl}/admin/leads/analytics/overview`);
      const body = await res.json();
      // Fails open: no baseline exposed and no first_contact_at floor applied.
      expect(body.speedToLeadSince).toBeNull();
      const floor = (captured.openWheres || []).find(
        (c) => c[0] === 'where' && c[1] === 'first_contact_at' && c[2] === '>=',
      );
      expect(floor).toBeFalsy();
    } finally {
      await new Promise((r) => server.close(r));
      if (prev === undefined) delete process.env.SPEED_TO_LEAD_FRESH_START;
      else process.env.SPEED_TO_LEAD_FRESH_START = prev;
    }
    // isolateModules recompiles the full admin-leads route graph, which can
    // exceed jest's 5s default under coverage + parallel workers.
  }, 30000);
});

describe('GET /admin/leads/analytics/overview — cost per customer and ad return (dashboard plan step 2)', () => {
  const { capitalAllocationFor } = require('../routes/admin-ads');
  const leadAttribution = require('../services/lead-attribution');
  beforeEach(() => {
    jest.clearAllMocks();
    mockLeadsDb({ monthLeads: [], openLeads: [], recentMinutes: [] });
    leadAttribution.calculateAllSourceROI.mockResolvedValueOnce([
      { totalCost: 100, totalRevenue: 300, conversions: 2 }, // a paid source
      { totalCost: 0, totalRevenue: 900, conversions: 5 }, // a referral: revenue that cost nothing
    ]);
  });

  test('cost per customer is the 90-day cost to win; the return counts paid sources only', async () => {
    capitalAllocationFor.mockResolvedValueOnce({ headline: { blendedCac: 412 } });
    const { server, baseUrl } = appServer();
    try {
      const body = await (await fetch(`${baseUrl}/admin/leads/analytics/overview`)).json();
      expect(capitalAllocationFor).toHaveBeenCalledWith('quarter');
      expect(body.cpa).toBe(412);
      expect(body.roi).toBe(200); // (300 - 100) / 100: the referral's 900 is no return on spend
      expect(body.revenue).toBe(1200);
    } finally {
      await new Promise((r) => server.close(r));
    }
  });

  test('a cost to win that cannot be read is null, never $0, and the overview still answers', async () => {
    capitalAllocationFor.mockRejectedValueOnce(new Error('ads tables unavailable'));
    const { server, baseUrl } = appServer();
    try {
      const res = await fetch(`${baseUrl}/admin/leads/analytics/overview`);
      expect(res.status).toBe(200);
      expect((await res.json()).cpa).toBeNull();
    } finally {
      await new Promise((r) => server.close(r));
    }
  });
});
