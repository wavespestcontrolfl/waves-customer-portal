/**
 * Read-only Route Fill status service + GET /api/admin/ads/route-fill route tests.
 * Pins zero DB writes, zero Google Ads SDK loading, owner-only auth, and all operational safety states.
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';
const ORIG_RF_LIVE = process.env.GATE_ADS_ROUTE_FILL_LIVE;
const ORIG_BUDGET_PUSH = process.env.GATE_ADS_BUDGET_LIVE_PUSH;
process.env.GATE_ADS_BUDGET_LIVE_PUSH = 'true';
delete process.env.GATE_ADS_ROUTE_FILL_LIVE;
jest.setTimeout(30000);

let mockCurrentRole = 'admin';

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../middleware/admin-auth', () => {
  const actual = jest.requireActual('../middleware/admin-auth');
  return {
    ...actual,
    adminAuthenticate: (req, _res, next) => {
      req.technician = { id: 'staff-1', role: mockCurrentRole };
      req.technicianId = 'staff-1';
      req.techRole = mockCurrentRole;
      return next();
    },
  };
});
// Must never touch google-ads SDK on read-only status calls.
jest.mock('../services/ads/google-ads', () => {
  throw new Error('google-ads SDK must not load for read-only route-fill status');
});

const mockBuildStatus = jest.fn();
jest.mock('../services/ads/route-fill-status', () => {
  const actual = jest.requireActual('../services/ads/route-fill-status');
  return {
    ...actual,
    buildRouteFillStatus: (...args) => mockBuildStatus(...args),
  };
});
jest.mock('../models/db', () => jest.fn(() => { throw new Error('route handler reads via route-fill-status service'); }));

const mockPanel = jest.fn(async () => null);
jest.mock('../services/ads/lsa-gap-fill', () => ({ loadAgentPanel: (...args) => mockPanel(...args) }));

const express = require('express');
const adsRouter = require('../routes/admin-ads');
const { buildRouteFillStatus } = jest.requireActual('../services/ads/route-fill-status');

const NOW = new Date('2026-12-20T23:30:00.000Z'); // 6:30 PM ET

const JOB_HEALTH_COLUMNS = new Set([
  'job_name', 'last_started_at', 'last_finished_at', 'last_success_at',
  'last_status', 'last_error', 'last_duration_ms', 'consecutive_failures',
  'created_at', 'updated_at',
]);

function makeFakeConn({ settings = {}, jobHealth = null, campaigns = [], budgetLog = [] } = {}) {
  const writeAttempted = jest.fn();
  const whereCalls = [];
  const conn = jest.fn((table) => {
    const chain = {
      where: jest.fn((...args) => {
        whereCalls.push({ table, args });
        return chain;
      }),
      whereIn: jest.fn(() => chain),
      join: jest.fn(() => chain),
      orderBy: jest.fn(() => chain),
      limit: jest.fn(() => chain),
      insert: (...args) => { writeAttempted('insert', table, args); throw new Error('read-only route must never insert'); },
      update: (...args) => { writeAttempted('update', table, args); throw new Error('read-only route must never update'); },
      del: (...args) => { writeAttempted('del', table, args); throw new Error('read-only route must never delete'); },
      select: jest.fn((...cols) => {
        if (table === 'job_health') {
          for (const col of cols) {
            if (!JOB_HEALTH_COLUMNS.has(col)) throw new Error(`column job_health.${col} does not exist`);
          }
        }
        return chain;
      }),
      first: jest.fn(async () => {
        if (table === 'job_health') return jobHealth;
        return null;
      }),
      then: (resolve, reject) => {
        if (table === 'system_settings') {
          const rows = Object.entries(settings)
            .filter(([, v]) => v !== undefined && v !== null)
            .map(([key, val]) => ({ key, value: typeof val === 'string' ? val : JSON.stringify(val) }));
          return Promise.resolve(rows).then(resolve, reject);
        }
        if (table === 'ad_campaigns') return Promise.resolve(campaigns).then(resolve, reject);
        if (table === 'ad_budget_log as l') {
          const onlyGoogle = whereCalls.some((w) => w.table === 'ad_budget_log as l' && w.args[0] === 'l.google_ads_updated' && w.args[1] === true);
          const filtered = onlyGoogle ? budgetLog.filter((r) => r.google_ads_updated === true) : budgetLog;
          return Promise.resolve(filtered).then(resolve, reject);
        }
        return Promise.resolve([]).then(resolve, reject);
      },
    };
    return chain;
  });
  conn.writeAttempted = writeAttempted;
  conn.whereCalls = whereCalls;
  return conn;
}

const PEST_CAMPAIGN = {
  id: 'c-pest',
  campaign_name: 'Waves Fill - Pest (route)',
  platform_campaign_id: '24535212382',
  status: 'paused',
  budget_mode: 'base',
  daily_budget_base: '1.00',
  daily_budget_current: '1.00',
  metadata: { route_line: 'pest' },
};
const LAWN_CAMPAIGN = {
  id: 'c-lawn',
  campaign_name: 'Waves Fill - Lawn (route)',
  platform_campaign_id: '24535212391',
  status: 'paused',
  budget_mode: 'base',
  daily_budget_base: '1.00',
  daily_budget_current: '1.00',
  metadata: { route_line: 'lawn' },
};

function makeCleanLastRun(overrides = {}) {
  return {
    at: '2026-12-20T23:00:03.900Z',
    tick: '2026-12-20T18',
    mode: 'shadow',
    dates: ['2026-12-21', '2027-01-03'],
    portfolio: {
      monthKey: '2026-12',
      monthSpend: 69.48,
      capDollars: 4500,
      warnDollars: 3600,
      byPlatform: { google_ads: 69.48, google_lsa: 0, facebook: 0 },
      tripped: false,
      latched: false,
      warning80: false,
      syncIncomplete: false,
      staleJobs: [],
      alertableStaleJobs: [],
      awaitingTodaySync: [],
    },
    campaigns: [
      {
        campaign_id: 'c-pest',
        line: 'pest',
        status: 'paused',
        open_stops: 38,
        staffed_capacity: 102,
        booked_stops: 64,
        sunday_open: 14,
        capacity_status: 'ok',
        action: 'base',
        budget_mode: 'base',
        reason: 'Route rule: 38 open stops across next 14d (>= 12) — running',
        targets: { ok: true, add: 0, remove: 0, unmapped: [], searchVerified: true, current: 32 },
      },
      {
        campaign_id: 'c-lawn',
        line: 'lawn',
        status: 'paused',
        open_stops: 38,
        staffed_capacity: 102,
        booked_stops: 64,
        sunday_open: 14,
        capacity_status: 'ok',
        action: 'base',
        budget_mode: 'base',
        reason: 'Route rule: 38 open stops across next 14d (>= 12) — running',
        targets: { ok: true, add: 0, remove: 0, unmapped: [], searchVerified: true, current: 32 },
      },
    ],
    ...overrides,
  };
}

let server;
let baseUrl;
beforeAll((done) => {
  const app = express();
  app.use(express.json());
  app.use('/api/admin/ads', adsRouter);
  server = app.listen(0, () => {
    baseUrl = `http://127.0.0.1:${server.address().port}`;
    done();
  });
});
afterAll((done) => {
  if (ORIG_RF_LIVE === undefined) delete process.env.GATE_ADS_ROUTE_FILL_LIVE;
  else process.env.GATE_ADS_ROUTE_FILL_LIVE = ORIG_RF_LIVE;
  if (ORIG_BUDGET_PUSH === undefined) delete process.env.GATE_ADS_BUDGET_LIVE_PUSH;
  else process.env.GATE_ADS_BUDGET_LIVE_PUSH = ORIG_BUDGET_PUSH;
  server.close(done);
});

beforeEach(() => {
  mockCurrentRole = 'admin';
  delete process.env.GATE_ADS_ROUTE_FILL_LIVE;
  process.env.GATE_ADS_BUDGET_LIVE_PUSH = 'true';
  mockBuildStatus.mockReset();
});

describe('GET /api/admin/ads/route-fill route', () => {
  test('returns status payload for admin and blocks technicians with 403', async () => {
    const sample = { status: 'watch_only', campaigns: [] };
    mockBuildStatus.mockResolvedValue(sample);

    const adminRes = await fetch(`${baseUrl}/api/admin/ads/route-fill`);
    expect(adminRes.status).toBe(200);
    expect(await adminRes.json()).toEqual({ ...sample, lsaAgent: null });

    mockCurrentRole = 'technician';
    const techRes = await fetch(`${baseUrl}/api/admin/ads/route-fill`);
    expect(techRes.status).toBe(403);
    expect([mockBuildStatus, mockPanel].map((fn) => fn.mock.calls.length)).toEqual([1, 1]);
  });

  test('the Local Services agent comes with it; one that cannot be read says so and the status still shows', async () => {
    mockCurrentRole = 'admin';
    mockBuildStatus.mockResolvedValue({ status: 'watch_only' });
    mockPanel.mockResolvedValueOnce({ mode: 'shadow' }).mockRejectedValueOnce(new Error('timeout'));
    const read = async () => (await fetch(`${baseUrl}/api/admin/ads/route-fill`)).json();
    expect([await read(), await read()]).toEqual([{ status: 'watch_only', lsaAgent: { mode: 'shadow' } }, { status: 'watch_only', lsaAgent: { failed: true } }]);
  });
});

describe('buildRouteFillStatus (read-only snapshot states)', () => {
  test('never_ran when system_settings has no last run (never fake zeros or 500)', async () => {
    const conn = makeFakeConn({ campaigns: [PEST_CAMPAIGN] });
    const res = await buildRouteFillStatus({ now: NOW, conn });

    expect(res.status).toBe('never_ran');
    expect(res.portfolio.status).toBe('unavailable');
    expect(res.portfolio.monthSpend).toBeNull();
    expect(res.campaigns).toHaveLength(1);
    expect(res.campaigns[0].pausedInGoogle).toBe(true);
    expect(res.campaigns[0].cpaGuard.status).toBe('unavailable');
    expect(res.campaigns[0].cpaCeilingDollars).toBe(400);
    expect(conn.writeAttempted).not.toHaveBeenCalled();
  });

  test('healthy watch_only snapshot reports shared pool, paused status, $400 CPA limit, and no fake green CPA OK', async () => {
    const conn = makeFakeConn({
      settings: {
        'ads.route_fill.last': makeCleanLastRun(),
        'ads.route_fill.history': [
          { at: '2026-12-20T21:00:00.000Z', tick: '2026-12-20T16', mode: 'shadow', campaigns: [{ campaign_id: 'c-pest', line: 'pest', budget_mode: 'base', open_stops: 38, staffed_capacity: 102, targets: { ok: true } }] },
          { at: '2026-12-20T23:00:00.000Z', tick: '2026-12-20T18', mode: 'shadow', campaigns: [{ campaign_id: 'c-pest', line: 'pest', budget_mode: 'stop', open_stops: 3, staffed_capacity: 102, targets: { ok: true } }] },
        ],
      },
      jobHealth: { job_name: 'ads-route-fill', last_status: 'success', last_started_at: '2026-12-20T23:00:00Z', last_finished_at: '2026-12-20T23:00:03Z', last_success_at: '2026-12-20T23:00:03Z', consecutive_failures: 0 },
      campaigns: [LAWN_CAMPAIGN, PEST_CAMPAIGN],
      budgetLog: [
        { campaign_id: 'c-gbp', campaign_name: 'GBP Search', previous_mode: 'stop', new_mode: 'base', previous_budget: '0.05', new_budget: '5.00', reason: 'Open stops above threshold', trigger: 'auto', google_ads_updated: true, created_at: '2026-11-21T05:00:06.000Z' },
        { campaign_id: 'c-gbp', campaign_name: 'GBP Search', previous_mode: 'base', new_mode: 'stop', previous_budget: '5.00', new_budget: '0.05', reason: 'Portal-only', trigger: 'manual', google_ads_updated: false, created_at: '2026-11-22T05:00:06.000Z' },
      ],
    });

    const res = await buildRouteFillStatus({ now: NOW, conn });
    expect(res.status).toBe('watch_only');
    expect(res.gates).toMatchObject({ routeFillLive: false, budgetLivePush: true, effectiveMode: 'shadow', lastRunMode: 'shadow', mismatch: false });
    expect(res.health).toMatchObject({ isStale: false, ageMinutes: 30, consecutiveFailures: 0, lastRunAt: '2026-12-20T23:00:00.000Z', lastFinishedAt: '2026-12-20T23:00:03.000Z' });
    expect(res.capacityPool).toMatchObject({ sharedPool: true, openStops: 38, staffedCapacity: 102, bookedStops: 64, sundayOpen: 14 });
    expect(res.portfolio).toMatchObject({ status: 'ok', monthSpend: 69.48, capDollars: 4500, isFloor: false });
    expect(res.portfolio.scopeNote).toContain('Watch-only mode does not auto-pause');
    expect(res.campaigns.map((c) => c.line)).toEqual(['pest', 'lawn']);
    expect(res.campaigns[0]).toMatchObject({
      pausedInGoogle: true,
      maxClickDollars: 15,
      cpaCeilingDollars: 400,
      config: { ok: true, verified: true, stopEligible: true, searchVerified: true, currentZips: 32 },
      cpaGuard: { status: 'no_recorded_warning', ceilingDollars: 400 },
    });
    expect(res.campaigns[1].maxClickDollars).toBe(10);
    expect(res.watchOnlySummary).toMatchObject({ totalChecks: 2, wouldChangeCount: 1, truncated: false });
    expect(res.recentBudgetChanges).toHaveLength(1);
    expect(res.recentBudgetChanges[0].googleAdsUpdated).toBe(true);
  });

  test('flags stale check, mode_mismatch, stopPending, CPA latch, config drift, low streak, and 24h recovery hold', async () => {
    process.env.GATE_ADS_ROUTE_FILL_LIVE = 'true';
    const activePest = {
      ...PEST_CAMPAIGN,
      status: 'active',
      budget_mode: 'stop',
      daily_budget_base: '25.00',
      daily_budget_current: '0.25',
      metadata: {
        route_line: 'pest',
        route_fill_stop: { stoppedAt: '2026-12-20T19:00:00.000Z', restoreCeilingCents: 2500, appliedStopCents: 25 },
        budget_hold: { mode: 'stop', until: '2026-12-25' },
      },
    };
    const activeLawn = {
      ...LAWN_CAMPAIGN,
      status: 'active',
      metadata: { route_line: 'lawn', cpa_guard_reset_at: '2026-12-01' },
    };
    const lastRun = makeCleanLastRun({
      at: '2026-12-20T20:00:00.000Z', // 3.5h old -> stale
      mode: 'shadow', // mismatch against live gate!
      portfolio: {
        monthKey: '2026-12', monthSpend: 1840, capDollars: 4500, warnDollars: 3600,
        byPlatform: { google_ads: 1200, google_lsa: 640, facebook: 0 },
        tripped: false, latched: false, warning80: false, syncIncomplete: true,
        staleJobs: ['google-lsa-sync'], alertableStaleJobs: ['google-lsa-sync'], awaitingTodaySync: [],
      },
      campaigns: [
        {
          campaign_id: 'c-pest', line: 'pest', status: 'active', open_stops: 3, staffed_capacity: 102, booked_stops: 99, sunday_open: 0, capacity_status: 'ok',
          action: 'hold', budget_mode: null, reason: '1st low tick',
          targets: { ok: false, add: 2, remove: 0, unmapped: [], searchVerified: true, current: 30, error: 'Google geo target drift (+2 -0)' },
        },
        {
          campaign_id: 'c-lawn', line: 'lawn', status: 'active', open_stops: 15, staffed_capacity: 80, booked_stops: 65, sunday_open: 0, capacity_status: 'ok',
          action: 'stop', budget_mode: 'stop', reason: 'CPA guard',
          cpa_guard: { tripped: false, earlyZeroWinWarning: false, spend: 842, wonCustomers: 1, costPerWon: 842 },
          targets: { ok: true, add: 0, remove: 0, unmapped: [], searchVerified: true, current: 32 },
        },
      ],
    });
    const conn = makeFakeConn({
      settings: {
        'ads.route_fill.last': lastRun,
        'ads.route_fill.state': {
          live: {
            'c-pest': { stopPending: true, lowStreak: 1, firstLowAt: '2026-12-20T15:00:00.000Z', firstLowDateEt: '2026-12-20', stopReason: 'capacity' },
          },
          shadow: {},
        },
        'ads.route_fill.cpa_latch': {
          'c-lawn': { resetAt: '2026-12-01', trigger: 'cpa_ceiling', spend: 842, trippedAt: '2026-12-19T14:00:00.000Z' },
        },
      },
      campaigns: [activePest, activeLawn],
    });

    const res = await buildRouteFillStatus({ now: NOW, conn });
    expect(res.status).toBe('stale');
    expect(res.health.isStale).toBe(true);
    expect(res.gates).toMatchObject({ effectiveMode: 'live', lastRunMode: 'shadow', mismatch: true });
    expect(res.capacityPool.sharedPool).toBe(false);
    expect(res.portfolio).toMatchObject({ status: 'sync_stale', isFloor: true, alertableStaleJobs: ['google-lsa-sync'] });

    const pest = res.campaigns.find((c) => c.id === 'c-pest');
    expect(pest.stopPending).toBe(true);
    expect(pest.config).toMatchObject({ ok: false, addZips: 2, currentZips: 30 });
    expect(pest.lowStreak).toMatchObject({ count: 1, neededChecks: 2 });
    expect(pest.recoveryHold).toMatchObject({ active: true, restoreCeilingDollars: 25, appliedStopDollars: 0.25, missingAnchor: false });
    expect(pest.ownerHold).toEqual({ active: true, mode: 'stop', until: '2026-12-25' });

    const lawn = res.campaigns.find((c) => c.id === 'c-lawn');
    expect(lawn.cpaGuard).toMatchObject({ status: 'latched', latched: true, spend: 842, trigger: 'cpa_ceiling' });
  });

  test('ignores expired CPA latch after resetAt changes and surfaces persisted monthly cap latch', async () => {
    const conn = makeFakeConn({
      settings: {
        'ads.route_fill.last': makeCleanLastRun(),
        'ads.route_fill.cap_latch': { monthKey: '2026-12', capDollars: 4500, monthSpend: 4512, trippedAt: '2026-12-18T12:00:00.000Z' },
        'ads.route_fill.cpa_latch': {
          'c-pest': { resetAt: '2026-11-01', trigger: 'cpa_ceiling', spend: 900, trippedAt: '2026-11-15T12:00:00.000Z' },
        },
      },
      campaigns: [{ ...PEST_CAMPAIGN, metadata: { route_line: 'pest', cpa_guard_reset_at: '2026-12-15' } }],
    });

    const res = await buildRouteFillStatus({ now: NOW, conn });
    expect(res.portfolio).toMatchObject({ status: 'tripped', tripped: true, latched: true, latchTrippedAt: '2026-12-18T12:00:00.000Z' });
    expect(res.campaigns[0].cpaGuard).toMatchObject({ status: 'no_recorded_warning', latched: false, spend: null, resetAt: '2026-12-15' });
  });

  test('counts shadow state transitions without double-counting repeated stops, flags stop-shortcut ZIPs as unverified, and surfaces failed runs', async () => {
    const repeatedStops = Array.from({ length: 4 }, (_, i) => ({
      at: `2026-12-20T${String(15 + i * 2).padStart(2, '0')}:00:00.000Z`,
      tick: `2026-12-20T${10 + i * 2}`,
      mode: 'shadow',
      campaigns: [{ campaign_id: 'c-pest', line: 'pest', budget_mode: 'stop', cpa_guard: { tripped: true } }],
    }));
    const lastRun = makeCleanLastRun({
      error: 'capacity read timeout',
      campaigns: [{
        campaign_id: 'c-pest', line: 'pest', status: 'paused',
        open_stops: 2, staffed_capacity: 102, booked_stops: 100, sunday_open: 0, capacity_status: 'ok',
        action: 'stop', budget_mode: 'stop', reason: 'Low open stops',
        // Stop shortcut omits add/remove and skips 32-ZIP check.
        targets: { ok: true, searchVerified: true, current: 0 },
      }],
    });
    const conn = makeFakeConn({
      settings: {
        'ads.route_fill.last': lastRun,
        'ads.route_fill.history': [
          { at: '2026-12-20T11:00:00.000Z', tick: '2026-12-20T06', mode: 'shadow', campaigns: [{ campaign_id: 'c-pest', line: 'pest', budget_mode: 'base' }] },
          { at: '2026-12-20T12:00:00.000Z', tick: '2026-12-20T07', mode: 'shadow', campaigns: [{ campaign_id: 'c-pest', line: 'pest', budget_mode: null }] },
          { at: '2026-12-20T13:00:00.000Z', tick: '2026-12-20T08', mode: 'shadow', campaigns: [{ campaign_id: 'c-pest', line: 'pest', budget_mode: 'base' }] },
          ...repeatedStops,
          { at: '2026-12-20T22:00:00.000Z', tick: '2026-12-20T17', mode: 'shadow', campaigns: [{ campaign_id: 'c-pest', line: 'pest', budget_mode: null, cpa_guard: { tripped: true } }] },
        ],
      },
      jobHealth: { job_name: 'ads-route-fill', last_status: 'failed', last_started_at: '2026-12-20T23:00:00Z', last_finished_at: '2026-12-20T23:00:02Z', last_error: 'capacity read timeout', consecutive_failures: 1 },
      campaigns: [PEST_CAMPAIGN],
    });

    const res = await buildRouteFillStatus({ now: NOW, conn });
    expect(res.status).toBe('failed');
    expect(res.watchOnlySummary).toMatchObject({ totalChecks: 8, wouldChangeCount: 1 });
    expect(res.campaigns[0].config).toMatchObject({ ok: false, verified: false, stopEligible: true, searchVerified: true, currentZips: 0 });
  });

  test('treats prior-month portfolio snapshot as unavailable instead of carrying last month spend into a new month', async () => {
    const conn = makeFakeConn({
      settings: {
        'ads.route_fill.last': makeCleanLastRun({
          portfolio: { ...makeCleanLastRun().portfolio, monthKey: '2026-11', monthSpend: 4520, tripped: true },
        }),
      },
      campaigns: [PEST_CAMPAIGN],
    });

    const res = await buildRouteFillStatus({ now: NOW, conn });
    expect(res.portfolio).toMatchObject({
      status: 'unavailable',
      monthKey: '2026-12',
      monthSpend: null,
      tripped: false,
      error: 'Last spend snapshot is from 2026-11',
    });
  });
});
