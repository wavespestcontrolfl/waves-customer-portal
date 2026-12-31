const mockQueryFirst = jest.fn();
const mockInsertReturning = jest.fn();
const mockInsert = jest.fn(() => ({ returning: mockInsertReturning, onConflict: () => ({ merge: () => Promise.resolve() }) }));
const mockUpdate = jest.fn();
// syncCampaigns' removed-campaign reconcile is where(platform).whereNotIn(ids)
// .whereNot(status).where(updated_at < fence).update(...) — kept on its own
// chain/mock so the upsert's mockUpdate assertions stay about the upsert.
const mockWhereNotIn = jest.fn();
const mockWhereNotNull = jest.fn();
const mockReconcileUpdate = jest.fn(() => Promise.resolve(0));
const mockWhere = jest.fn(() => {
  const chain = { first: mockQueryFirst, update: mockUpdate, forUpdate: jest.fn(() => chain) };
  chain.whereNotNull = (col) => { mockWhereNotNull(col); return chain; };
  chain.whereNotIn = (...args) => {
    mockWhereNotIn(...args);
    const rc = { whereNot: () => rc, where: () => rc, update: mockReconcileUpdate };
    return rc;
  };
  return chain;
});
const mockDb = jest.fn(() => ({ where: mockWhere, insert: mockInsert }));
// syncCampaigns upserts inside a row-locked transaction now.
mockDb.transaction = (cb) => cb(mockDb);
const mockRaw = jest.fn(() => Promise.resolve());
mockDb.raw = mockRaw;
mockDb.fn = { now: () => 'NOW()' };

jest.mock('../models/db', () => mockDb);

jest.mock('../services/logger', () => ({
  error: jest.fn(),
  warn: jest.fn(),
  info: jest.fn(),
}));

const mockCustomerQuery = jest.fn();
const mockMutateResources = jest.fn();
const mockCustomerFactory = jest.fn(() => ({
  query: mockCustomerQuery,
  mutateResources: mockMutateResources,
}));
const mockGoogleAdsApi = jest.fn(() => ({ Customer: mockCustomerFactory }));

jest.mock('google-ads-api', () => ({
  GoogleAdsApi: mockGoogleAdsApi,
  enums: {
    CampaignStatus: {
      2: 'ENABLED',
      3: 'PAUSED',
      4: 'REMOVED',
      ENABLED: 2,
      PAUSED: 3,
      REMOVED: 4,
    },
    SearchTermTargetingStatus: {
      2: 'ADDED', 3: 'EXCLUDED', 4: 'ADDED_EXCLUDED', 5: 'NONE',
      ADDED: 2, EXCLUDED: 3, ADDED_EXCLUDED: 4, NONE: 5,
    },
    SearchTermMatchType: { 2: 'BROAD', 3: 'EXACT', 4: 'PHRASE', BROAD: 2, EXACT: 3, PHRASE: 4 },
  },
}));
// google-ads-api and uuid are REAL installed packages — these mocks must NOT
// be `virtual: true`. A virtual mock is registered under a synthesized name
// key instead of the resolved module path, and in a shared jest worker whose
// caches were warmed by an earlier suite the service's require can resolve
// straight to the real library, bypassing the mock — which is how this suite
// went red only in CI (syncCampaigns made a live OAuth call and swallowed
// "invalid_client", so every configured-path test saw [] / null).

jest.mock('uuid', () => ({
  v4: jest.fn(() => 'uuid-1'),
}));

const GoogleAds = require('../services/ads/google-ads');

describe('Google Ads campaign sync', () => {
  const env = process.env;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env = {
      ...env,
      GOOGLE_ADS_DEVELOPER_TOKEN: 'developer-token',
      GOOGLE_ADS_CLIENT_ID: 'client-id',
      GOOGLE_ADS_CLIENT_SECRET: 'client-secret',
      GOOGLE_ADS_REFRESH_TOKEN: 'refresh-token',
      GOOGLE_ADS_CUSTOMER_ID: '3393936713',
      GOOGLE_ADS_LOGIN_CUSTOMER_ID: '8507694331',
    };
  });

  afterAll(() => {
    process.env = env;
  });

  test('writes Google budgets into the existing ad_campaigns budget columns', async () => {
    mockQueryFirst.mockResolvedValue(null);
    mockInsertReturning.mockResolvedValue([{
      id: 'uuid-1',
      platform_campaign_id: '22594274874',
      status: 'paused',
      daily_budget_base: 5,
      daily_budget_current: 5,
    }]);
    mockCustomerQuery.mockResolvedValue([{
      campaign: {
        id: '22594274874',
        name: 'Waves Pest Control - GBP Search',
        status: 3,
        advertising_channel_type: 'SEARCH',
      },
      campaign_budget: {
        amount_micros: 5_000_000,
      },
    }]);

    const results = await GoogleAds.syncCampaigns();

    expect(results).toHaveLength(1);
    expect(results[0].status).toBe('paused');
    expect(mockInsert).toHaveBeenCalledWith(expect.objectContaining({
      platform: 'google_ads',
      platform_campaign_id: '22594274874',
      status: 'paused',
      daily_budget_base: 5,
      daily_budget_current: 5,
    }));
    expect(mockInsert.mock.calls[0][0]).not.toHaveProperty('daily_budget');
  });

  test('preserves daily_budget_base while the local row is throttled', async () => {
    // A pushed capacity throttle (stop = 1% of base) read back from Google
    // must not become the new canonical base — a later green-capacity run
    // could never restore full spend.
    mockQueryFirst.mockResolvedValue({
      id: 'row-1',
      platform_campaign_id: '22594274874',
      budget_mode: 'stop',
      daily_budget_base: 40,
    });
    mockUpdate.mockResolvedValue(1);
    mockCustomerQuery.mockResolvedValue([{
      campaign: { id: '22594274874', name: 'Sarasota Pest', status: 2, advertising_channel_type: 'SEARCH' },
      campaign_budget: { amount_micros: 400_000 },
    }]);

    const results = await GoogleAds.syncCampaigns();

    const updateArg = mockUpdate.mock.calls[0][0];
    expect(updateArg).not.toHaveProperty('daily_budget_base');
    expect(updateArg.daily_budget_current).toBe(0.4);
    expect(results[0].daily_budget_base).toBe(40);
  });

  test('preserves stored base in base mode too — a failed restore leaves the throttle live', async () => {
    // setMode back to 'base' commits mode='base' locally even when the push
    // fails, so Google can still be running the old $0.40 throttle at the
    // next sync. Trusting that live amount as the new base would leave the
    // campaign permanently throttled (reconcile would "enforce" $0.40); a
    // legitimate Ads-Manager edit is indistinguishable from this state, so
    // base only ever changes through /admin/ads setBudget.
    mockQueryFirst.mockResolvedValue({
      id: 'row-1',
      platform_campaign_id: '22594274874',
      budget_mode: 'base',
      daily_budget_base: 40,
    });
    mockUpdate.mockResolvedValue(1);
    mockCustomerQuery.mockResolvedValue([{
      campaign: { id: '22594274874', name: 'Sarasota Pest', status: 2, advertising_channel_type: 'SEARCH' },
      campaign_budget: { amount_micros: 400_000 },
    }]);

    const results = await GoogleAds.syncCampaigns();

    const updateArg = mockUpdate.mock.calls[0][0];
    expect(updateArg).not.toHaveProperty('daily_budget_base');
    expect(updateArg.daily_budget_current).toBe(0.4);
    expect(results[0].daily_budget_base).toBe(40);
  });

  test('backfills base from live only when the stored base is null', async () => {
    mockQueryFirst.mockResolvedValue({
      id: 'row-1',
      platform_campaign_id: '22594274874',
      budget_mode: null,
      daily_budget_base: null,
    });
    mockUpdate.mockResolvedValue(1);
    mockCustomerQuery.mockResolvedValue([{
      campaign: { id: '22594274874', name: 'Sarasota Pest', status: 2, advertising_channel_type: 'SEARCH' },
      campaign_budget: { amount_micros: 45_000_000 },
    }]);

    await GoogleAds.syncCampaigns();

    expect(mockUpdate.mock.calls[0][0]).toEqual(expect.objectContaining({
      daily_budget_base: 45,
      daily_budget_current: 45,
    }));
  });

  test('enables campaigns using the current mutateResources update format', async () => {
    mockMutateResources.mockResolvedValue({});

    const result = await GoogleAds.enableCampaign('22594274874');

    expect(result).toEqual({
      success: true,
      platformCampaignId: '22594274874',
      status: 'active',
    });
    expect(mockMutateResources).toHaveBeenCalledWith([{
      entity: 'campaign',
      operation: 'update',
      resource: {
        resource_name: 'customers/3393936713/campaigns/22594274874',
        status: 2,
      },
    }]);
  });

  test('pauses campaigns using the current mutateResources update format', async () => {
    mockMutateResources.mockResolvedValue({});

    const result = await GoogleAds.pauseCampaign('22594274874');

    expect(result).toEqual({
      success: true,
      platformCampaignId: '22594274874',
      status: 'paused',
    });
    expect(mockMutateResources).toHaveBeenCalledWith([{
      entity: 'campaign',
      operation: 'update',
      resource: {
        resource_name: 'customers/3393936713/campaigns/22594274874',
        status: 3,
      },
    }]);
  });

  test('updates campaign budgets using the current mutateResources update format', async () => {
    mockCustomerQuery.mockResolvedValue([{
      campaign: {
        id: '22594274874',
        campaign_budget: 'customers/3393936713/campaignBudgets/987654321',
      },
      campaign_budget: { amount_micros: '4000000' },
    }]);
    mockMutateResources.mockResolvedValue({});

    const result = await GoogleAds.updateBudget('22594274874', 5);

    expect(result).toEqual({
      success: true,
      platformCampaignId: '22594274874',
      dailyBudget: 5,
      // The pre-mutation live amount, observed by the same query that
      // resolves the budget resource — rollback restore target.
      previousDailyBudget: 4,
    });
    expect(mockMutateResources).toHaveBeenCalledWith([{
      entity: 'campaign_budget',
      operation: 'update',
      resource: {
        resource_name: 'customers/3393936713/campaignBudgets/987654321',
        amount_micros: 5000000,
      },
    }]);
  });

  test('refuses to update a SHARED campaign budget', async () => {
    // A shared budget backs multiple campaigns — one row's capacity push
    // would throttle every campaign on it.
    mockCustomerQuery.mockResolvedValue([{
      campaign: {
        id: '22594274874',
        campaign_budget: 'customers/3393936713/campaignBudgets/987654321',
      },
      campaign_budget: {
        explicitly_shared: true,
      },
    }]);

    const result = await GoogleAds.updateBudget('22594274874', 5);

    expect(result).toBeNull();
    expect(mockMutateResources).not.toHaveBeenCalled();
  });

  test('P0-1: updateBudget with requireDirection refuses before mutateResources if live Google budget moved wrong-way or is unreadable', async () => {
    // Live Google dropped from $40 to $20 after sync; advisor decrease to $30 would raise spend -> refuse!
    mockCustomerQuery.mockResolvedValueOnce([{
      campaign: { id: '22594274874', campaign_budget: 'customers/3393936713/campaignBudgets/987654321' },
      campaign_budget: { amount_micros: '20000000' },
    }]);
    await expect(GoogleAds.updateBudget('22594274874', 30, { requireDirection: 'decrease' }))
      .rejects.toMatchObject({ code: 'budget_direction_invalid' });
    expect(mockMutateResources).not.toHaveBeenCalled();

    // Unreadable/missing live amount_micros -> refuse before mutating!
    mockCustomerQuery.mockResolvedValueOnce([{
      campaign: { id: '22594274874', campaign_budget: 'customers/3393936713/campaignBudgets/987654321' },
      campaign_budget: { amount_micros: null },
    }]);
    await expect(GoogleAds.updateBudget('22594274874', 30, { requireDirection: 'decrease' }))
      .rejects.toMatchObject({ code: 'budget_direction_invalid' });
    expect(mockMutateResources).not.toHaveBeenCalled();

    // Valid decrease ($40 live -> $30) proceeds and mutates Google Ads.
    mockCustomerQuery.mockResolvedValueOnce([{
      campaign: { id: '22594274874', campaign_budget: 'customers/3393936713/campaignBudgets/987654321' },
      campaign_budget: { amount_micros: '40000000' },
    }]);
    mockMutateResources.mockResolvedValueOnce({});
    const ok = await GoogleAds.updateBudget('22594274874', 30, { requireDirection: 'decrease' });
    expect(ok).toMatchObject({ success: true, dailyBudget: 30, previousDailyBudget: 40 });
    expect(mockMutateResources).toHaveBeenCalledTimes(1);
  });

  test('updateBudget allowAtOrBelow skips mutateResources when live budget is already below stop target and verifyReadback checks post-write amount', async () => {
    // Live Google is $0.25, stop target is $0.50 -> clean noop without raising spend.
    mockCustomerQuery.mockResolvedValueOnce([{
      campaign: { id: '22594274874', campaign_budget: 'customers/3393936713/campaignBudgets/987654321' },
      campaign_budget: { amount_micros: '250000' },
    }]);
    const noop = await GoogleAds.updateBudget('22594274874', 0.5, {
      requireDirection: 'decrease',
      allowAtOrBelow: true,
      verifyReadback: true,
    });
    expect(noop).toEqual({
      success: true,
      noop: true,
      platformCampaignId: '22594274874',
      dailyBudget: 0.25,
      previousDailyBudget: 0.25,
    });
    expect(mockMutateResources).not.toHaveBeenCalled();

    // Valid decrease ($50 -> $0.50) with matching read-back succeeds.
    mockCustomerQuery
      .mockResolvedValueOnce([{
        campaign: { id: '22594274874', campaign_budget: 'customers/3393936713/campaignBudgets/987654321' },
        campaign_budget: { amount_micros: '50000000' },
      }])
      .mockResolvedValueOnce([{ campaign: { id: '22594274874' }, campaign_budget: { amount_micros: '500000' } }]);
    mockMutateResources.mockResolvedValueOnce({});
    const verified = await GoogleAds.updateBudget('22594274874', 0.5, {
      requireDirection: 'decrease',
      allowAtOrBelow: true,
      verifyReadback: true,
    });
    expect(verified).toMatchObject({ success: true, dailyBudget: 0.5, previousDailyBudget: 50 });

    // Read-back mismatch ($50 still returned after write) preserves mutated state + pre-mutation budget for rollback.
    mockCustomerQuery
      .mockResolvedValueOnce([{
        campaign: { id: '22594274874', campaign_budget: 'customers/3393936713/campaignBudgets/987654321' },
        campaign_budget: { amount_micros: '50000000' },
      }])
      .mockResolvedValueOnce([{ campaign: { id: '22594274874' }, campaign_budget: { amount_micros: '50000000' } }]);
    mockMutateResources.mockResolvedValueOnce({});
    const mismatch = await GoogleAds.updateBudget('22594274874', 0.5, {
      requireDirection: 'decrease',
      allowAtOrBelow: true,
      verifyReadback: true,
    });
    expect(mismatch).toEqual({
      success: false,
      mutated: true,
      readbackFailed: true,
      platformCampaignId: '22594274874',
      dailyBudget: 0.5,
      previousDailyBudget: 50,
    });

    // Read-back query error after successful mutateResources ALSO preserves mutated state + pre-mutation budget.
    mockCustomerQuery
      .mockResolvedValueOnce([{
        campaign: { id: '22594274874', campaign_budget: 'customers/3393936713/campaignBudgets/987654321' },
        campaign_budget: { amount_micros: '500000' },
      }])
      .mockRejectedValueOnce(new Error('read-back timeout'));
    mockMutateResources.mockResolvedValueOnce({});
    const queryErr = await GoogleAds.updateBudget('22594274874', 50, { verifyReadback: true });
    expect(queryErr).toEqual({
      success: false,
      mutated: true,
      readbackFailed: true,
      platformCampaignId: '22594274874',
      dailyBudget: 50,
      previousDailyBudget: 0.5,
    });
  });

  test('gaqlDateRange returns a finite, dashed YYYY-MM-DD range', () => {
    const { since, until } = GoogleAds._private.gaqlDateRange(7, new Date('2026-06-27T12:00:00Z'));
    expect(since).toBe('2026-06-20');
    expect(until).toBe('2026-06-27');
    // dashed literals, NOT the old 'YYYYMMDD' that Google rejects
    expect(since).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  test('syncDailyPerformance uses a bounded segments.date BETWEEN range (not open-ended >=)', async () => {
    mockCustomerQuery.mockResolvedValue([]); // no rows → no db work; we only inspect the query
    await GoogleAds.syncDailyPerformance(7);
    const gaql = mockCustomerQuery.mock.calls[0][0];
    // Google Ads rejects an open-ended segments.date filter (query_error 55).
    expect(gaql).toMatch(/segments\.date BETWEEN '\d{4}-\d{2}-\d{2}' AND '\d{4}-\d{2}-\d{2}'/);
    expect(gaql).not.toMatch(/segments\.date >=/);
  });

  test('missed searches are their own query, and a failure there keeps the night\'s spend', async () => {
    mockCustomerQuery.mockResolvedValueOnce([]).mockRejectedValueOnce(new Error('share refused'));
    await expect(GoogleAds.syncDailyPerformance(7, { throwOnError: true })).resolves.toEqual([]);
    const [spend, share] = mockCustomerQuery.mock.calls.slice(-2).map(([gaql]) => gaql);
    expect(spend).not.toContain('impression_share');
    expect(share).toMatch(/search_impression_share[\s\S]*segments\.date BETWEEN '\d{4}-\d{2}-\d{2}' AND/);
  });

  test('syncSearchTerms also uses a bounded BETWEEN range', async () => {
    mockCustomerQuery.mockResolvedValue([]);
    await GoogleAds.syncSearchTerms(30);
    const gaql = mockCustomerQuery.mock.calls[0][0];
    expect(gaql).toMatch(/segments\.date BETWEEN '\d{4}-\d{2}-\d{2}' AND '\d{4}-\d{2}-\d{2}'/);
    expect(gaql).not.toMatch(/segments\.date >=/);
  });
});

describe('syncSearchTerms retires terms missing from the latest snapshot (Codex r8 on #5486)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    process.env = {
      ...process.env,
      GOOGLE_ADS_DEVELOPER_TOKEN: 'developer-token',
      GOOGLE_ADS_CLIENT_ID: 'client-id',
      GOOGLE_ADS_CLIENT_SECRET: 'client-secret',
      GOOGLE_ADS_REFRESH_TOKEN: 'refresh-token',
      GOOGLE_ADS_CUSTOMER_ID: '3393936713',
    };
  });

  test('rows not rewritten by this run are zeroed and stamped with the run time', async () => {
    mockCustomerQuery.mockResolvedValue([]);
    await GoogleAds.syncSearchTerms(30, { throwOnError: true });
    const retire = mockWhere.mock.calls.find((c) => c[0] === 'updated_at' && c[1] === '<');
    expect(retire).toBeTruthy();
    const runAt = retire[2];
    expect(runAt).toBeInstanceOf(Date);
    expect(mockUpdate).toHaveBeenCalledWith({
      impressions: 0, clicks: 0, cost: 0, conversions: 0, conversion_value: 0, updated_at: runAt,
    });
  });

  test('rows for a campaign missing locally: the run throws inside the transaction (rolled back), so no retirement and no success record (Codex r12)', async () => {
    mockCustomerQuery.mockResolvedValue([{
      campaign: { id: 999 }, search_term_view: { search_term: 'synthetic orphan term', status: 'NONE' },
      metrics: { impressions: 3, clicks: 1, cost_micros: 2_000_000, conversions: 0, conversions_value: 0 },
    }]);
    mockQueryFirst.mockResolvedValue(null); // no local ad_campaigns row
    await expect(GoogleAds.syncSearchTerms(30, { throwOnError: true })).rejects.toMatchObject({ code: 'search_terms_incomplete' });
    expect(mockWhere.mock.calls.find((c) => c[0] === 'updated_at' && c[1] === '<')).toBeUndefined();
    expect(mockInsert.mock.calls.find((c) => c[0]?.key === GoogleAds.SEARCH_TERMS_SYNCED_KEY)).toBeUndefined();
  });

  test('runs serialize on an advisory lock, and a run older than the committed snapshot writes nothing (Codex r13)', async () => {
    mockCustomerQuery.mockResolvedValue([{
      campaign: { id: 1 }, search_term_view: { search_term: 'synthetic term', status: 'NONE' },
      metrics: { impressions: 3, clicks: 1, cost_micros: 2_000_000, conversions: 0, conversions_value: 0 },
    }]);
    // The committed snapshot was fetched after this run's fetch.
    mockQueryFirst.mockResolvedValueOnce({ key: GoogleAds.SEARCH_TERMS_SYNCED_KEY, value: new Date(Date.now() + 60000).toISOString() });
    const out = await GoogleAds.syncSearchTerms(30, { throwOnError: true });
    expect(out).toEqual([]);
    expect(mockRaw).toHaveBeenCalledWith(expect.stringMatching(/pg_advisory_xact_lock/), [GoogleAds.SEARCH_TERMS_SYNCED_KEY]);
    expect(mockUpdate).not.toHaveBeenCalled();
    expect(mockInsert).not.toHaveBeenCalled();
  });

  describe('targeting status is stored in status, never in match_type', () => {
    const termRow = (status, extra = {}) => ({
      campaign: { id: 1 }, search_term_view: { search_term: 'synthetic term', status },
      metrics: { impressions: 3, clicks: 1, cost_micros: 2_000_000, conversions: 0, conversions_value: 0 },
      ...extra,
    });
    const stored = async (row) => {
      mockCustomerQuery.mockResolvedValue([row]);
      // 1st first() = snapshot mark, 2nd = local campaign, 3rd = existing term row.
      mockQueryFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: 'camp-1' }).mockResolvedValueOnce(null);
      await GoogleAds.syncSearchTerms(30, { throwOnError: true });
      return mockInsert.mock.calls.map((c) => c[0]).find((r) => r?.search_term === 'synthetic term');
    };

    test.each([
      [2, 'added'], [3, 'excluded'], [4, 'added_excluded'], [5, 'none'],
      ['EXCLUDED', 'excluded'], ['NONE', 'none'], [0, 'unknown'], [1, 'unknown'], [99, 'unknown'], [undefined, 'unknown'],
    ])('Google status %p is stored as %p', async (google, expected) => {
      const row = await stored(termRow(google));
      expect(row.status).toBe(expected);
      expect(row.match_type).toBeNull();
    });

    test('the query does not segment by match type, so one row per term keeps its full numbers', async () => {
      mockCustomerQuery.mockResolvedValue([]);
      await GoogleAds.syncSearchTerms(30);
      expect(mockCustomerQuery.mock.calls[0][0]).not.toMatch(/search_term_match_type/);
      expect(mockCustomerQuery.mock.calls[0][0]).toMatch(/search_term_view\.status/);
    });

    test('a row that carries the match-type segment stores its lowercase name', async () => {
      const row = await stored(termRow(5, { segments: { search_term_match_type: 4 } }));
      expect(row.match_type).toBe('phrase');
      expect(row.status).toBe('none');
    });
  });

  test('records a run-level success, even for an empty snapshot (Codex r9)', async () => {
    mockCustomerQuery.mockResolvedValue([]);
    await GoogleAds.syncSearchTerms(30, { throwOnError: true });
    expect(GoogleAds.SEARCH_TERMS_SYNCED_KEY).toBe('ads.search_terms.last_synced_at');
    const mark = mockInsert.mock.calls.find((c) => c[0]?.key === GoogleAds.SEARCH_TERMS_SYNCED_KEY);
    expect(mark).toBeTruthy();
    expect(new Date(mark[0].value).toString()).not.toBe('Invalid Date');
  });
});

describe('sync freshness fence (r12)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    process.env = {
      ...process.env,
      GOOGLE_ADS_DEVELOPER_TOKEN: 'developer-token',
      GOOGLE_ADS_CLIENT_ID: 'client-id',
      GOOGLE_ADS_CLIENT_SECRET: 'client-secret',
      GOOGLE_ADS_REFRESH_TOKEN: 'refresh-token',
      GOOGLE_ADS_CUSTOMER_ID: '3393936713',
      GOOGLE_ADS_LOGIN_CUSTOMER_ID: '8507694331',
    };
  });

  it('skips a row a local writer touched after the sync fetch began', async () => {
    mockCustomerQuery.mockResolvedValue([{
      campaign: { id: 111, name: 'Pest Bradenton', status: 2, advertising_channel_type: 'SEARCH' },
      campaign_budget: { amount_micros: 30_000_000 },
      metrics: {},
    }]);
    // The locked re-read shows the row was updated AFTER fetchStartedAt —
    // e.g. a compensating rollback restored a failed push mid-sync. Writing
    // our pre-rollback observation would resurrect the failed amount.
    mockQueryFirst.mockResolvedValue({
      id: 'row-1', daily_budget_base: '40', daily_budget_current: '40',
      updated_at: new Date(Date.now() + 60_000),
    });

    const results = await GoogleAds.syncCampaigns();

    expect(mockUpdate).not.toHaveBeenCalled();
    expect(results).toHaveLength(1); // still reported, from local state
  });

  it('still mirrors a row untouched since before the fetch', async () => {
    mockCustomerQuery.mockResolvedValue([{
      campaign: { id: 111, name: 'Pest Bradenton', status: 2, advertising_channel_type: 'SEARCH' },
      campaign_budget: { amount_micros: 30_000_000 },
      metrics: {},
    }]);
    mockQueryFirst.mockResolvedValue({
      id: 'row-1', daily_budget_base: '40', daily_budget_current: '40',
      updated_at: new Date(Date.now() - 3600_000),
    });

    await GoogleAds.syncCampaigns();

    expect(mockUpdate).toHaveBeenCalled();
  });
});

describe('sync failure propagation + removed-campaign reconcile', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    process.env = {
      ...process.env,
      GOOGLE_ADS_DEVELOPER_TOKEN: 'developer-token',
      GOOGLE_ADS_CLIENT_ID: 'client-id',
      GOOGLE_ADS_CLIENT_SECRET: 'client-secret',
      GOOGLE_ADS_REFRESH_TOKEN: 'refresh-token',
      GOOGLE_ADS_CUSTOMER_ID: '3393936713',
    };
  });

  const syncs = [
    ['syncCampaigns', (opts) => GoogleAds.syncCampaigns(opts)],
    ['syncDailyPerformance', (opts) => GoogleAds.syncDailyPerformance(7, opts)],
    ['syncSearchTerms', (opts) => GoogleAds.syncSearchTerms(30, opts)],
  ];

  test.each(syncs)('%s keeps returning [] by default when the API errors', async (_n, run) => {
    mockCustomerQuery.mockRejectedValue(new Error('invalid_grant'));
    await expect(run()).resolves.toEqual([]);
  });

  test.each(syncs)('%s rethrows under { throwOnError: true } (scheduler path)', async (_n, run) => {
    mockCustomerQuery.mockRejectedValue(new Error('invalid_grant'));
    await expect(run({ throwOnError: true })).rejects.toThrow('invalid_grant');
  });

  test.each(syncs)('%s stays a silent no-op when not configured, even with throwOnError', async (_n, run) => {
    delete process.env.GOOGLE_ADS_REFRESH_TOKEN;
    // getCustomer() caches the handle once built; isConfigured() gates first.
    await expect(run({ throwOnError: true })).resolves.toEqual([]);
    expect(mockCustomerQuery).not.toHaveBeenCalled();
  });

  test('marks google_ads rows Google no longer returns as removed (fenced on updated_at)', async () => {
    mockCustomerQuery.mockResolvedValue([{
      campaign: { id: 111, name: 'Pest Bradenton', status: 2, advertising_channel_type: 'SEARCH' },
      campaign_budget: { amount_micros: 30_000_000 },
    }]);
    mockQueryFirst.mockResolvedValue({ id: 'row-1', platform_campaign_id: '111', daily_budget_base: '30', updated_at: new Date(Date.now() - 3600_000) });
    mockUpdate.mockResolvedValue(1);
    mockReconcileUpdate.mockResolvedValue(2);

    await GoogleAds.syncCampaigns();

    expect(mockWhere).toHaveBeenCalledWith({ platform: 'google_ads' });
    expect(mockWhereNotIn).toHaveBeenCalledWith('platform_campaign_id', ['111']);
    // knex compiles an empty NOT IN to always-true; NULL-id (manual) rows must be fenced explicitly.
    expect(mockWhereNotNull).toHaveBeenCalledWith('platform_campaign_id');
    expect(mockReconcileUpdate).toHaveBeenCalledWith(expect.objectContaining({ status: 'removed' }));
  });

  test('reconciles against the metric-free identity query, so a zero-metric live campaign is kept', async () => {
    // Metrics query omits campaign 222 (all-zero metrics); identity query returns both.
    mockCustomerQuery
      .mockResolvedValueOnce([{
        campaign: { id: 111, name: 'Pest Bradenton', status: 2, advertising_channel_type: 'SEARCH' },
        campaign_budget: { amount_micros: 30_000_000 },
      }])
      .mockResolvedValueOnce([{ campaign: { id: 111 } }, { campaign: { id: 222 } }]);
    mockQueryFirst.mockResolvedValue({ id: 'row-1', platform_campaign_id: '111', daily_budget_base: '30', updated_at: new Date(Date.now() - 3600_000) });
    mockUpdate.mockResolvedValue(1);

    await GoogleAds.syncCampaigns();

    const identityGaql = mockCustomerQuery.mock.calls[1][0];
    expect(identityGaql).toMatch(/SELECT\s+campaign\.id\s+FROM campaign/);
    expect(identityGaql).not.toMatch(/metrics\./);
    expect(mockWhereNotIn).toHaveBeenCalledWith('platform_campaign_id', ['111', '222']);
  });

  test('does not reconcile when the identity query fails', async () => {
    mockCustomerQuery
      .mockResolvedValueOnce([])
      .mockRejectedValueOnce(new Error('INTERNAL_ERROR'));
    await expect(GoogleAds.syncCampaigns({ throwOnError: true })).rejects.toThrow('INTERNAL_ERROR');
    expect(mockReconcileUpdate).not.toHaveBeenCalled();
  });

  test('does not reconcile when the campaign fetch errored', async () => {
    mockCustomerQuery.mockRejectedValue(new Error('PERMISSION_DENIED'));
    await GoogleAds.syncCampaigns();
    expect(mockReconcileUpdate).not.toHaveBeenCalled();
  });
});
