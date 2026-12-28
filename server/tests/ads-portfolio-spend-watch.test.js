/**
 * Independent Portfolio Spend Watch (Google Ads all types + LSA + Meta),
 * real job_health sync freshness, monthly cap latch, truthful alerts validated by REAL composeAdminAlert,
 * and morning-ops-audit-checks portfolio surfacing.
 */
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
const mockNotifyAdmin = jest.fn(async () => ({ id: 'notif-1' }));
jest.mock('../services/notification-service', () => ({ notifyAdmin: mockNotifyAdmin }));
const mockEpisodes = { openAdminAlertKeys: jest.fn(async () => []), closeAdminAlertKeys: jest.fn(async () => 0) };
jest.mock('../services/admin-alert-episodes', () => mockEpisodes);

const portfolioWatch = require('../services/ads/portfolio-spend-watch');
const { composeAdminAlert } = require('../services/admin-alert-compose');
const { _private: { checkRouteFillSetting } } = require('../services/morning-ops-audit-checks');

const NOW = new Date('2026-12-20T15:00:00Z'); // 10:00 AM ET Sunday Dec 20, 2026
const SIX_AM_ET = new Date('2026-12-20T11:00:02Z'); // 6:00:02 AM ET

function makeConn({
  campaigns = [],
  spendRows = [],
  jobHealthRows = [],
  settings = {},
} = {}) {
  const store = { ...settings };
  const state = { queriedIds: null, queriedJobs: null, dateFilters: [] };
  const conn = (table) => {
    if (table === 'ad_campaigns') {
      let platforms = null;
      const b = {
        whereIn: (_col, vals) => { platforms = vals; return b; },
        select: () => Promise.resolve(campaigns.filter((c) => !platforms || platforms.includes(c.platform))),
      };
      return b;
    }
    if (table === 'ad_performance_daily') {
      const b = {
        whereIn: (_col, ids) => { state.queriedIds = ids; return b; },
        where: (col, op, val) => { state.dateFilters.push([col, op, val]); return b; },
        select: () => Promise.resolve(spendRows),
      };
      return b;
    }
    if (table === 'job_health') {
      const b = {
        whereIn: (_col, jobs) => { state.queriedJobs = jobs; return b; },
        select: () => Promise.resolve(jobHealthRows.filter((r) => !state.queriedJobs || state.queriedJobs.includes(r.job_name))),
      };
      return b;
    }
    if (table === 'system_settings') {
      return {
        where: ({ key }) => ({ first: () => Promise.resolve(key in store ? { key, value: store[key] } : null) }),
        insert: (row) => ({
          onConflict: () => ({
            merge: () => { store[row.key] = row.value; return Promise.resolve(); },
          }),
        }),
      };
    }
    throw new Error(`Unexpected table ${table}`);
  };
  return { conn, store, state };
}

beforeEach(() => { jest.clearAllMocks(); });

describe('evaluatePortfolioSpend', () => {
  const ALL_CAMPAIGNS = [
    { id: 'g-search', platform: 'google_ads', status: 'active', campaign_type: '2' },
    { id: 'g-pmax', platform: 'google_ads', status: 'paused', campaign_type: 'PERFORMANCE_MAX' },
    { id: 'g-disp', platform: 'google_ads', status: 'removed', campaign_type: 'DISPLAY' },
    { id: 'lsa-1', platform: 'google_lsa', status: 'active', campaign_type: null },
    { id: 'fb-1', platform: 'facebook', status: 'paused', campaign_type: null },
  ];
  const FRESH_JOBS = [
    { job_name: 'google-ads-sync', last_status: 'success', last_success_at: NOW.toISOString() },
    { job_name: 'google-lsa-sync', last_status: 'success', last_success_at: NOW.toISOString() },
    { job_name: 'meta-ads-campaigns', last_status: 'success', last_success_at: NOW.toISOString() },
    { job_name: 'meta-ads-performance', last_status: 'success', last_success_at: NOW.toISOString() },
  ];

  test('sums ALL Google Ads (Search, PMax, Display, paused/removed) + LSA + Meta in integer cents and checks all 4 real sync jobs', async () => {
    const { conn, state } = makeConn({
      campaigns: ALL_CAMPAIGNS,
      spendRows: [
        { campaign_id: 'g-search', cost: '1200.10' },
        { campaign_id: 'g-pmax', cost: '800.20' },
        { campaign_id: 'g-disp', cost: '300.05' },
        { campaign_id: 'lsa-1', cost: '1100.40' },
        { campaign_id: 'fb-1', cost: '400.25' },
      ],
      jobHealthRows: FRESH_JOBS,
    });
    const out = await portfolioWatch.evaluatePortfolioSpend(conn, { now: NOW });
    expect(state.queriedIds).toEqual(['g-search', 'g-pmax', 'g-disp', 'lsa-1', 'fb-1']);
    expect(state.queriedJobs).toEqual(['google-ads-sync', 'google-lsa-sync', 'meta-ads-campaigns', 'meta-ads-performance']);
    expect(state.dateFilters).toEqual([['date', '>=', '2026-12-01'], ['date', '<=', '2026-12-20']]);
    expect(out).toMatchObject({
      monthKey: '2026-12',
      monthSpend: 3801,
      capDollars: 4500,
      warnDollars: 3600,
      byPlatform: { google_ads: 2300.35, google_lsa: 1100.4, facebook: 400.25 },
      tripped: false,
      warning80: true,
      syncIncomplete: false,
      staleJobs: [],
      alertableStaleJobs: [],
    });
  });

  test('latches monthly cap trip so mid-month platform spend restatement ($4520 -> $4480) stays tripped, and resets next month', async () => {
    const first = makeConn({
      campaigns: ALL_CAMPAIGNS,
      spendRows: [{ campaign_id: 'g-search', cost: '2520' }, { campaign_id: 'lsa-1', cost: '2000' }],
      jobHealthRows: FRESH_JOBS,
    });
    const tripped = await portfolioWatch.evaluatePortfolioSpend(first.conn, { now: NOW });
    expect(tripped.tripped).toBe(true);
    expect(tripped.latched).toBe(false);
    expect(JSON.parse(first.store[portfolioWatch.CAP_LATCH_KEY])).toMatchObject({ monthKey: '2026-12', capDollars: 4500, monthSpend: 4520 });

    // Spend later restated down below $4,500 in same month -> stays tripped via latch!
    const restated = makeConn({
      campaigns: ALL_CAMPAIGNS,
      spendRows: [{ campaign_id: 'g-search', cost: '2480' }, { campaign_id: 'lsa-1', cost: '2000' }],
      jobHealthRows: FRESH_JOBS,
      settings: first.store,
    });
    const stillTripped = await portfolioWatch.evaluatePortfolioSpend(restated.conn, { now: NOW });
    expect(stillTripped.tripped).toBe(true);
    expect(stillTripped.latched).toBe(true);

    // Next month (2027-01) clears latch cleanly.
    const nextMonthNow = new Date('2027-01-02T15:00:00Z');
    const nextMonth = makeConn({
      campaigns: ALL_CAMPAIGNS,
      spendRows: [{ campaign_id: 'g-search', cost: '100' }],
      jobHealthRows: FRESH_JOBS.map((j) => ({ ...j, last_success_at: nextMonthNow.toISOString() })),
      settings: first.store,
    });
    const reset = await portfolioWatch.evaluatePortfolioSpend(nextMonth.conn, { now: nextMonthNow });
    expect(reset.tripped).toBe(false);
    expect(reset.latched).toBe(false);
  });

  test('distinguishes 6:00 AM running sync / awaiting-today sync (blocks raises, no page) from failed or >26h stale sync (pages owner)', async () => {
    const yesterday6am = new Date('2026-12-19T11:00:00Z').toISOString(); // 24h before SIX_AM_ET, 28h before NOW
    // At 6:00:02 AM ET while google-ads-sync is running (last success 24h ago <= 26h): blocks raises, zero alertable stale jobs!
    const runningAt6 = makeConn({
      campaigns: [{ id: 'g-1', platform: 'google_ads', status: 'active' }],
      spendRows: [],
      jobHealthRows: [{ job_name: 'google-ads-sync', last_status: 'running', last_success_at: yesterday6am }],
    });
    const r6 = await portfolioWatch.evaluatePortfolioSpend(runningAt6.conn, { now: SIX_AM_ET });
    expect(r6.syncIncomplete).toBe(true);
    expect(r6.staleJobs).toEqual(['google-ads-sync']);
    expect(r6.alertableStaleJobs).toEqual([]);

    // At 10:00 AM ET with last success yesterday 4 PM ET (18h ago <= 26h, but before today): blocks raises via awaitingTodaySync, no alert!
    const yesterday4pm = new Date('2026-12-19T21:00:00Z').toISOString();
    const awaitingToday = makeConn({
      campaigns: [{ id: 'fb-1', platform: 'facebook', status: 'paused' }],
      spendRows: [],
      jobHealthRows: [
        { job_name: 'meta-ads-campaigns', last_status: 'success', last_success_at: NOW.toISOString() },
        { job_name: 'meta-ads-performance', last_status: 'success', last_success_at: yesterday4pm },
      ],
    });
    const rAwait = await portfolioWatch.evaluatePortfolioSpend(awaitingToday.conn, { now: NOW });
    expect(rAwait.syncIncomplete).toBe(true);
    expect(rAwait.awaitingTodaySync).toEqual(['meta-ads-performance']);
    expect(rAwait.alertableStaleJobs).toEqual([]);

    // Failed or >26h old Meta job IS alertable!
    const failedMeta = makeConn({
      campaigns: [{ id: 'fb-1', platform: 'facebook', status: 'paused' }],
      spendRows: [],
      jobHealthRows: [
        { job_name: 'meta-ads-campaigns', last_status: 'success', last_success_at: NOW.toISOString() },
        { job_name: 'meta-ads-performance', last_status: 'failed', last_success_at: NOW.toISOString() },
      ],
    });
    const rFail = await portfolioWatch.evaluatePortfolioSpend(failedMeta.conn, { now: NOW });
    expect(rFail.syncIncomplete).toBe(true);
    expect(rFail.alertableStaleJobs).toEqual(['meta-ads-performance']);
  });
});

describe('notifyPortfolioSpend (real composeAdminAlert validation)', () => {
  test('emits composeAdminAlert-valid truthful alerts for 80%, 100% (all branches), and stale sync', async () => {
    const basePortfolio = { monthKey: '2026-12', capDollars: 4500, byPlatform: { google_ads: 2000, google_lsa: 2000, facebook: 500 } };

    // 1) 80% warning
    await portfolioWatch.notifyPortfolioSpend({ ...basePortfolio, monthSpend: 3650, tripped: false, warning80: true, alertableStaleJobs: [] }, { now: NOW });
    expect(mockNotifyAdmin).toHaveBeenCalledWith(
      'lead',
      'Leads — Monthly ad spend reached 80 percent of cap',
      expect.stringContaining('$3650'),
      expect.objectContaining({ dedupeKey: 'ads-portfolio:spend-80:2026-12' }),
    );

    // 2) 100% cap with gate OFF
    mockNotifyAdmin.mockClear();
    await portfolioWatch.notifyPortfolioSpend({ ...basePortfolio, monthSpend: 4550, tripped: true, warning80: true, alertableStaleJobs: [] }, { liveGateOn: false, now: NOW });
    expect(mockNotifyAdmin).toHaveBeenCalledWith(
      'lead',
      'Leads — Monthly ad spend cap reached',
      expect.stringContaining('auto-pause is off'),
      expect.objectContaining({ dedupeKey: 'ads-spend:2026-12' }),
    );

    // 3) 100% cap with gate ON and Route Fill paused
    mockNotifyAdmin.mockClear();
    await portfolioWatch.notifyPortfolioSpend({ ...basePortfolio, monthSpend: 4550, tripped: true, warning80: true, alertableStaleJobs: [] }, { liveGateOn: true, pauseSummary: { paused: 2, failed: 0 }, now: NOW });
    expect(mockNotifyAdmin).toHaveBeenCalledWith(
      'lead',
      'Leads — Monthly ad spend cap reached',
      expect.stringContaining('Route Fill paused, LSA and Meta continue separately'),
      expect.any(Object),
    );

    // The cap and two campaigns at once: still one alert, with every reason in its detail
    mockNotifyAdmin.mockClear();
    const issue = (key, short) => ({ key, short, action: 'Route Fill ad hit CPA guard', why: `Reason ${key}.` });
    await portfolioWatch.notifyPortfolioSpend({ ...basePortfolio, monthSpend: 4550, tripped: true, alertableStaleJobs: [] }, {
      liveGateOn: true, pauseSummary: { paused: 2, failed: 0 }, now: NOW, issues: [issue('cost:a', 'a campaign over its cost limit'), issue('no-wins:b', 'a campaign with no wins')],
    });
    expect(mockNotifyAdmin).toHaveBeenCalledTimes(1);
    const [, title, body, opts] = mockNotifyAdmin.mock.calls[0];
    expect(title).toBe('Leads — Ad spend: 3 problems');
    expect(body).toBe('Check the monthly cap, a campaign over its cost limit, a campaign with no wins.');
    expect(opts).toMatchObject({ dedupeKey: 'ads-spend:2026-12', detail: expect.stringContaining('Reason no-wins:b.') });
    expect(opts.ringOnRefresh({}, { 'shown:cap:paused': true, 'shown:cost:a': true })).toBe(true);
    expect(opts.ringOnRefresh({}, { 'shown:cap:paused': true, 'shown:cost:a': true, 'shown:no-wins:b': true, 'shown:cost:c': true })).toBe(false);

    // 4) 100% cap with pause failure + stale sync alert
    mockNotifyAdmin.mockClear();
    await portfolioWatch.notifyPortfolioSpend({ ...basePortfolio, monthSpend: 4550, tripped: true, alertableStaleJobs: ['meta-ads-performance'] }, { liveGateOn: true, pauseSummary: { paused: 0, failed: 1 }, now: NOW });
    expect(mockNotifyAdmin).toHaveBeenCalledTimes(2);
    expect(mockNotifyAdmin.mock.calls[0][2]).toContain('auto-pause failed');
    expect(mockNotifyAdmin.mock.calls[1][1]).toBe('Leads — Ad spend sync is stale');
    expect(mockNotifyAdmin.mock.calls[1][3].dedupeKey).toBe('ads-portfolio:spend-sync-stale:2026-12-20');
    // Confirm composeAdminAlert accepts the real contract with zero violations
    expect(() => composeAdminAlert({
      area: 'Leads', severity: 'needs-you', who: 'person', link: '/admin/ppc?tab=route-fill',
      action: 'Ad spend sync is stale', why: mockNotifyAdmin.mock.calls[1][2],
      subject: { type: 'check', id: 'portfolio-spend-sync' }, doneWhen: 'check_ads_sync',
    })).not.toThrow();
    expect(mockNotifyAdmin.mock.calls[0][3].link).toBe('/admin/ppc?tab=route-fill');
    expect(mockNotifyAdmin.mock.calls[1][3].link).toBe('/admin/ppc?tab=route-fill');

    // Monthly cap alert refreshes on dedupe and re-rings ONLY when pauseOutcome changes
    const capOpts = mockNotifyAdmin.mock.calls[0][3];
    expect(capOpts).toMatchObject({
      refreshOnDedupe: true,
      bumpOnRefresh: true,
      metadata: expect.objectContaining({ itemKeys: ['cap:pause_failed'] }),
    });
    expect(typeof capOpts.ringOnRefresh).toBe('function');
    expect(capOpts.ringOnRefresh({}, { 'shown:cap:paused': true })).toBe(true);
    expect(capOpts.ringOnRefresh({}, { 'shown:cap:pause_failed': true })).toBe(false);
  });
});

describe('morning-ops-audit-checks checkRouteFillSetting', () => {
  test('surfaces portfolio cap trip and stale spend sync even when campaigns list is empty', async () => {
    const makeAuditConn = (lastValue) => (table) => {
      if (table === 'system_settings') return { where: () => ({ first: async () => ({ value: JSON.stringify(lastValue) }) }) };
      throw new Error(`Unexpected table ${table}`);
    };

    const tripped = await checkRouteFillSetting(makeAuditConn({
      campaigns: [],
      portfolio: { tripped: true, monthSpend: 4600, capDollars: 4500, syncIncomplete: false, staleJobs: [] },
    }));
    expect(tripped).toMatchObject({
      key: 'ads-route-fill:portfolio',
      detail: 'Monthly ad spend reached $4600 of $4500 cap',
    });

    const stale = await checkRouteFillSetting(makeAuditConn({
      campaigns: [],
      portfolio: { tripped: false, monthSpend: 500, capDollars: 4500, syncIncomplete: true, staleJobs: ['meta-ads-performance'] },
    }));
    expect(stale).toMatchObject({
      key: 'ads-route-fill:portfolio',
      detail: 'Ad spend sync incomplete (meta-ads-performance)',
    });
  });
});

describe('one open stale-sync alert', () => {
  const key = (day) => `ads-portfolio:spend-sync-stale:2026-12-${day}`;
  const run = (health) => portfolioWatch.notifyPortfolioSpend({ monthKey: '2026-12', monthSpend: 10, capDollars: 4500, byPlatform: {}, ...health }, { now: NOW });
  beforeEach(() => {
    mockEpisodes.openAdminAlertKeys.mockReset().mockResolvedValue([key(19), key(20)]);
    mockEpisodes.closeAdminAlertKeys.mockReset().mockResolvedValue(1);
    mockNotifyAdmin.mockReset().mockResolvedValue({ id: 'notif-1' });
  });
  const closed = () => mockEpisodes.closeAdminAlertKeys.mock.calls.map(([, keys]) => keys);

  test("today's alert replaces yesterday's", async () => {
    await run({ alertableStaleJobs: ['meta'], syncIncomplete: true });
    expect(closed()).toEqual([[key(19)]]);
  });
  test('an alert that did not save closes nothing', async () => {
    mockNotifyAdmin.mockResolvedValue(null);
    await run({ alertableStaleJobs: ['meta'], syncIncomplete: true });
    expect(closed()).toEqual([]);
  });
  test('every one closes once the sync ran again, and none while that is unknown', async () => {
    await run({ alertableStaleJobs: [], syncIncomplete: true });
    await portfolioWatch.notifyPortfolioSpend({ error: 'down' }, { now: NOW });
    expect(closed()).toEqual([]);
    await run({ alertableStaleJobs: [], syncIncomplete: false });
    expect(closed()).toEqual([[key(19), key(20)]]);
  });
});
