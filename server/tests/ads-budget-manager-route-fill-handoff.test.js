// BudgetManager <-> Route Fill ownership handoff and locked same-mode reconcile tests.

jest.mock('../services/logger', () => ({ error: jest.fn(), warn: jest.fn(), info: jest.fn() }));

const mockGoogle = {
  isConfigured: jest.fn(() => true),
  updateBudget: jest.fn(),
};
jest.mock('../services/ads/google-ads', () => mockGoogle);

const mockFeatureGates = {
  isEnabled: jest.fn(() => true),
  adsRouteFillLive: jest.fn(() => false),
  adsGapRuleMode: jest.fn(() => 'off'),
  adsCapacityWorkDaysLive: jest.fn(() => false),
};
jest.mock('../config/feature-gates', () => mockFeatureGates);

const mockDbRows = {
  campaigns: [],
  updates: [],
  logs: [],
};

function makeTable(name) {
  if (name === 'ad_campaigns') {
    const filters = {};
    const q = {
      where(a, b) {
        if (typeof a === 'object') Object.assign(filters, a);
        else filters[a] = b;
        return q;
      },
      forUpdate() { return q; },
      first() {
        const found = mockDbRows.campaigns.find((c) => Object.entries(filters).every(([k, v]) => c[k] === v));
        return Promise.resolve(found ? { ...found } : null);
      },
      update(patch) {
        mockDbRows.updates.push({ filters: { ...filters }, patch });
        const found = mockDbRows.campaigns.find((c) => Object.entries(filters).every(([k, v]) => c[k] === v));
        if (found) Object.assign(found, patch);
        return Promise.resolve(1);
      },
      then(resolve, reject) {
        const list = mockDbRows.campaigns.filter((c) => Object.entries(filters).every(([k, v]) => c[k] === v));
        return Promise.resolve(list).then(resolve, reject);
      },
    };
    return q;
  }
  if (name === 'ad_targets') {
    return { first: () => Promise.resolve({ capacity_green_max: 70, capacity_yellow_max: 85, capacity_orange_max: 95 }) };
  }
  if (name === 'ad_budget_log') {
    return {
      insert: (row) => {
        mockDbRows.logs.push(row);
        return Promise.resolve([row]);
      },
    };
  }
  throw new Error(`Unexpected table in test: ${name}`);
}

const mockDb = jest.fn((name) => makeTable(name));
mockDb.transaction = async (fn) => fn((name) => makeTable(name));
jest.mock('../models/db', () => mockDb);

const budgetManager = require('../services/ads/budget-manager');

const makeCampaign = (over = {}) => ({
  id: 'c-route',
  campaign_name: 'Waves Fill - Pest (route)',
  platform: 'google_ads',
  campaign_type: '2',
  platform_campaign_id: '24535212382',
  status: 'active',
  budget_mode: 'base',
  daily_budget_base: 50,
  daily_budget_current: 50,
  metadata: { route_line: 'pest' },
  ...over,
});

beforeEach(() => {
  jest.clearAllMocks();
  mockDbRows.campaigns = [];
  mockDbRows.updates = [];
  mockDbRows.logs = [];
  mockFeatureGates.isEnabled.mockReturnValue(true);
  mockFeatureGates.adsRouteFillLive.mockReturnValue(false);
  mockGoogle.isConfigured.mockReturnValue(true);
  mockGoogle.updateBudget.mockResolvedValue({ success: true, previousDailyBudget: 50 });
  jest.spyOn(budgetManager, 'getCapacityForArea').mockResolvedValue({ utilizationPct: 99, booked: 8, slots: 8, techs: 1 });
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('adjustBudgets route-fill single automated owner', () => {
  test('when GATE_ADS_ROUTE_FILL_LIVE is ON, adjustBudgets excludes route-marked campaigns and still manages regular Search campaigns', async () => {
    mockFeatureGates.adsRouteFillLive.mockReturnValue(true);
    mockDbRows.campaigns = [
      makeCampaign({ id: 'c-route', campaign_name: 'Waves Fill - Pest (route)', metadata: { route_line: 'pest' } }),
      makeCampaign({ id: 'c-regular', campaign_name: 'Waves Search - Pest', platform_campaign_id: '999', metadata: null }),
    ];

    const summary = await budgetManager.adjustBudgets();

    expect(summary).toMatchObject({ evaluated: 1, changed: 1, failed: 0 });
    expect(mockGoogle.updateBudget).toHaveBeenCalledTimes(1);
    expect(mockGoogle.updateBudget).toHaveBeenCalledWith('999', 0.5);
    expect(mockDbRows.updates).toHaveLength(1);
    expect(mockDbRows.updates[0].filters).toEqual({ id: 'c-regular' });
  });

  test('when GATE_ADS_ROUTE_FILL_LIVE is OFF, adjustBudgets STILL excludes route-marked campaigns and only manages regular Search campaigns', async () => {
    mockFeatureGates.adsRouteFillLive.mockReturnValue(false);
    mockDbRows.campaigns = [
      makeCampaign({ id: 'c-route', campaign_name: 'Waves Fill - Pest (route)', metadata: { route_line: 'pest' } }),
      makeCampaign({ id: 'c-regular', campaign_name: 'Waves Search - Pest', platform_campaign_id: '999', metadata: null }),
    ];

    const summary = await budgetManager.adjustBudgets();

    expect(summary).toMatchObject({ evaluated: 1, changed: 1, failed: 0 });
    expect(mockGoogle.updateBudget).toHaveBeenCalledTimes(1);
    expect(mockGoogle.updateBudget).toHaveBeenCalledWith('999', 0.5);
    expect(mockDbRows.updates).toHaveLength(1);
    expect(mockDbRows.updates[0].filters).toEqual({ id: 'c-regular' });
  });
});

describe('setMode preventRaise and verifyReadback', () => {
  test('stop push with preventRaise keeps lower live Google budget without raising spend and records actual amount', async () => {
    mockDbRows.campaigns = [makeCampaign({ budget_mode: 'base', daily_budget_base: 50, daily_budget_current: 50 })];
    mockGoogle.updateBudget.mockResolvedValue({
      success: true,
      noop: true,
      platformCampaignId: '24535212382',
      dailyBudget: 0.25,
      previousDailyBudget: 0.25,
    });

    const res = await budgetManager.setMode('c-route', 'stop', 'CPA guard stop', {
      requireLivePush: true,
      requireActive: true,
      trigger: 'auto',
      allowSameModeReconcile: true,
      preventRaise: true,
      verifyReadback: true,
    });

    expect(mockGoogle.updateBudget).toHaveBeenCalledWith('24535212382', 0.5, {
      requireDirection: 'decrease',
      allowAtOrBelow: true,
      verifyReadback: true,
    });
    expect(res).toMatchObject({
      previousMode: 'base',
      newMode: 'stop',
      newBudget: 0.25,
      googleAdsUpdated: false,
      livePushAttempted: true,
    });
    expect(mockDbRows.updates[0].patch).toMatchObject({ budget_mode: 'stop', daily_budget_current: 0.25 });
    expect(mockDbRows.logs[0]).toMatchObject({ new_mode: 'stop', new_budget: 0.25, google_ads_updated: false });
  });

  test('locked row already in stop mode below the 1% floor is a clean noop with preventRaise', async () => {
    mockDbRows.campaigns = [makeCampaign({ budget_mode: 'stop', daily_budget_base: 50, daily_budget_current: 0.25 })];

    const res = await budgetManager.setMode('c-route', 'stop', 'Route rule: full', {
      requireLivePush: true,
      requireActive: true,
      trigger: 'auto',
      allowSameModeReconcile: true,
      preventRaise: true,
      verifyReadback: true,
    });

    expect(res).toMatchObject({ noop: true, newMode: 'stop', newBudget: 0.25, googleAdsUpdated: false });
    expect(mockGoogle.updateBudget).not.toHaveBeenCalled();
    expect(mockDbRows.updates).toHaveLength(0);
  });

  test('forceLiveVerify on a stopped row verifies live Google Ads budget: noop writes nothing, upward drift slashes immediately', async () => {
    // 1) Live Google is already at $0.50 floor -> read-only verify noop (zero DB/log writes).
    mockDbRows.campaigns = [makeCampaign({ budget_mode: 'stop', daily_budget_base: 50, daily_budget_current: 0.5 })];
    mockGoogle.updateBudget.mockResolvedValueOnce({
      success: true,
      noop: true,
      platformCampaignId: '24535212382',
      dailyBudget: 0.5,
      previousDailyBudget: 0.5,
    });

    const verified = await budgetManager.setMode('c-route', 'stop', 'Monthly cap guard', {
      requireLivePush: true,
      requireActive: true,
      trigger: 'auto',
      allowSameModeReconcile: true,
      respectActiveHold: true,
      holdCheckDate: '2026-11-23',
      preventRaise: true,
      verifyReadback: true,
      forceLiveVerify: true,
    });

    expect(mockGoogle.updateBudget).toHaveBeenCalledWith('24535212382', 0.5, {
      requireDirection: 'decrease',
      allowAtOrBelow: true,
      verifyReadback: true,
    });
    expect(verified).toMatchObject({ noop: true, newMode: 'stop', newBudget: 0.5, googleAdsUpdated: false, livePushAttempted: true });
    expect(mockDbRows.updates).toHaveLength(0);
    expect(mockDbRows.logs).toHaveLength(0);

    // 2) Live Google was manually raised to $50/day while local DB still said stop/$0.50 -> slash immediately and log.
    mockGoogle.updateBudget.mockResolvedValueOnce({
      success: true,
      platformCampaignId: '24535212382',
      dailyBudget: 0.5,
      previousDailyBudget: 50,
    });

    const slashed = await budgetManager.setMode('c-route', 'stop', 'Monthly cap guard', {
      requireLivePush: true,
      requireActive: true,
      trigger: 'auto',
      allowSameModeReconcile: true,
      respectActiveHold: true,
      holdCheckDate: '2026-11-23',
      preventRaise: true,
      verifyReadback: true,
      forceLiveVerify: true,
    });

    expect(slashed).toMatchObject({ newMode: 'stop', newBudget: 0.5, googleAdsUpdated: true, livePushAttempted: true });
    expect(slashed.noop).toBeUndefined();
    expect(mockDbRows.updates).toHaveLength(1);
    expect(mockDbRows.logs).toHaveLength(1);
    expect(mockDbRows.logs[0]).toMatchObject({ new_mode: 'stop', new_budget: 0.5, google_ads_updated: true });

    // 3) Active owner hold still takes precedence even when forceLiveVerify is true.
    mockGoogle.updateBudget.mockClear();
    mockDbRows.campaigns = [makeCampaign({
      budget_mode: 'stop',
      daily_budget_base: 50,
      daily_budget_current: 0.5,
      metadata: { route_line: 'pest', budget_hold: { mode: 'base', until: '2026-11-25' } },
    })];
    const held = await budgetManager.setMode('c-route', 'stop', 'Monthly cap guard', {
      requireLivePush: true,
      requireActive: true,
      trigger: 'auto',
      allowSameModeReconcile: true,
      respectActiveHold: true,
      holdCheckDate: '2026-11-23',
      preventRaise: true,
      verifyReadback: true,
      forceLiveVerify: true,
    });
    expect(held).toMatchObject({ skipped: 'budget_hold', updated: false, googleAdsUpdated: false });
    expect(mockGoogle.updateBudget).not.toHaveBeenCalled();
  });

  test('post-mutation read-back failure triggers compensating rollbackAfterLivePush with pre-mutation live amount', async () => {
    mockDbRows.campaigns = [makeCampaign({ budget_mode: 'stop', daily_budget_base: 50, daily_budget_current: 0.5 })];
    mockGoogle.updateBudget.mockResolvedValueOnce({
      success: false,
      mutated: true,
      readbackFailed: true,
      platformCampaignId: '24535212382',
      dailyBudget: 50,
      previousDailyBudget: 0.5,
    });
    const rollbackSpy = jest.spyOn(budgetManager, 'rollbackAfterLivePush').mockResolvedValueOnce(
      Object.assign(new Error('restored to $0.50'), { code: 'apply_rolled_back' }),
    );

    await expect(budgetManager.setMode('c-route', 'base', 'Route rule: open slots', {
      requireLivePush: true,
      requireActive: true,
      trigger: 'auto',
      allowSameModeReconcile: true,
      verifyReadback: true,
    })).rejects.toMatchObject({ code: 'apply_rolled_back' });

    expect(rollbackSpy).toHaveBeenCalledTimes(1);
    expect(rollbackSpy).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'c-route', budget_mode: 'stop' }),
      expect.objectContaining({ code: 'live_push_readback_failed' }),
      50,
      expect.any(Date),
      expect.any(String),
      0.5,
    );
    expect(mockDbRows.updates).toHaveLength(0);
  });
});

describe('setMode allowSameModeReconcile', () => {
  test('pushes same-mode budget drift under FOR UPDATE lock, updates ad_campaigns, and writes ad_budget_log', async () => {
    mockDbRows.campaigns = [makeCampaign({ budget_mode: 'base', daily_budget_base: 50, daily_budget_current: 0.5 })];
    mockGoogle.updateBudget.mockResolvedValue({ success: true, previousDailyBudget: 0.5 });

    const res = await budgetManager.setMode('c-route', 'base', 'Route rule: pest room', {
      requireLivePush: true,
      requireActive: true,
      trigger: 'auto',
      allowSameModeReconcile: true,
    });

    expect(res).toMatchObject({
      previousMode: 'base',
      newMode: 'base',
      newBudget: 50,
      googleAdsUpdated: true,
    });
    expect(mockGoogle.updateBudget).toHaveBeenCalledWith('24535212382', 50);
    expect(mockDbRows.updates).toHaveLength(1);
    expect(mockDbRows.updates[0].patch).toMatchObject({ budget_mode: 'base', daily_budget_current: 50 });
    expect(mockDbRows.updates[0].patch.updated_at).toBeInstanceOf(Date);
    expect(mockDbRows.logs).toHaveLength(1);
    expect(mockDbRows.logs[0]).toMatchObject({
      campaign_id: 'c-route',
      previous_mode: 'base',
      new_mode: 'base',
      previous_budget: 0.5,
      new_budget: 50,
      trigger: 'auto',
      google_ads_updated: true,
    });
  });

  test('returns noop with zero Google Ads calls when locked row already matches expected budget', async () => {
    mockDbRows.campaigns = [makeCampaign({ budget_mode: 'base', daily_budget_base: 50, daily_budget_current: 50 })];

    const res = await budgetManager.setMode('c-route', 'base', 'Route rule: pest room', {
      requireLivePush: true,
      requireActive: true,
      trigger: 'auto',
      allowSameModeReconcile: true,
    });

    expect(res).toMatchObject({ noop: true, googleAdsUpdated: false, livePushAttempted: false });
    expect(mockGoogle.updateBudget).not.toHaveBeenCalled();
    expect(mockDbRows.updates).toHaveLength(0);
    expect(mockDbRows.logs).toHaveLength(0);
  });

  test('respectActiveHold skips without mutating Google Ads or DB when locked row carries an active owner hold', async () => {
    mockDbRows.campaigns = [makeCampaign({
      budget_mode: 'stop',
      daily_budget_base: 50,
      daily_budget_current: 0.5,
      metadata: { route_line: 'pest', budget_hold: { mode: 'stop', until: '2026-11-25' } },
    })];

    const res = await budgetManager.setMode('c-route', 'base', 'Route rule: pest room', {
      requireLivePush: true,
      requireActive: true,
      trigger: 'auto',
      allowSameModeReconcile: true,
      respectActiveHold: true,
      holdCheckDate: '2026-11-23',
    });

    expect(res).toMatchObject({ skipped: 'budget_hold', updated: false, googleAdsUpdated: false, livePushAttempted: false });
    expect(mockGoogle.updateBudget).not.toHaveBeenCalled();
    expect(mockDbRows.updates).toHaveLength(0);
    expect(mockDbRows.logs).toHaveLength(0);
  });
});
