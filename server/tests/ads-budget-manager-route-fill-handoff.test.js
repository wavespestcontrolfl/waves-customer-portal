// BudgetManager <-> Route Fill ownership handoff and locked same-mode reconcile tests.

jest.mock('../services/logger', () => ({ error: jest.fn(), warn: jest.fn(), info: jest.fn() }));

const mockGoogle = {
  isConfigured: jest.fn(() => true),
  updateBudget: jest.fn(),
  pauseCampaign: jest.fn(),
  enableCampaign: jest.fn(),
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
  failNextLogInsert: false,
  failNextCampaignUpdate: false,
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
        if (mockDbRows.failNextCampaignUpdate) {
          mockDbRows.failNextCampaignUpdate = false;
          return Promise.reject(new Error('db update failed'));
        }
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
      where: (filters) => ({
        first: () => Promise.resolve(mockDbRows.logs.find((l) => Object.entries(filters).every(([k, v]) => l[k] === v)) || null),
      }),
      insert: (row) => {
        if (mockDbRows.failNextLogInsert) {
          mockDbRows.failNextLogInsert = false;
          return Promise.reject(new Error('audit log insert failed'));
        }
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
  mockDbRows.failNextLogInsert = false;
  mockDbRows.failNextCampaignUpdate = false;
  mockFeatureGates.isEnabled.mockReturnValue(true);
  mockFeatureGates.adsRouteFillLive.mockReturnValue(false);
  mockGoogle.isConfigured.mockReturnValue(true);
  mockGoogle.updateBudget.mockResolvedValue({ success: true, previousDailyBudget: 50 });
  mockGoogle.pauseCampaign.mockResolvedValue({ success: true, verified: true, status: 'paused', previousStatus: 'active' });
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

describe('safety guards: direction-aware rollback, expired-hold isolation, and verified emergency pause', () => {
  test('preventRaise downward stop read-back or DB persist failure NEVER calls rollbackAfterLivePush or raises Google budget', async () => {
    mockDbRows.campaigns = [makeCampaign({ budget_mode: 'base', daily_budget_base: 50, daily_budget_current: 50 })];
    mockGoogle.updateBudget.mockResolvedValueOnce({
      success: false,
      mutated: true,
      readbackFailed: true,
      platformCampaignId: '24535212382',
      dailyBudget: 0.5,
      previousDailyBudget: 50,
    });
    const rollbackSpy = jest.spyOn(budgetManager, 'rollbackAfterLivePush');

    await expect(budgetManager.setMode('c-route', 'stop', 'Capacity stop', {
      requireLivePush: true,
      requireActive: true,
      trigger: 'auto',
      allowSameModeReconcile: true,
      preventRaise: true,
      verifyReadback: true,
    })).rejects.toMatchObject({ code: 'live_push_readback_failed', stopPending: true });
    expect(rollbackSpy).not.toHaveBeenCalled();
    expect(mockGoogle.updateBudget).toHaveBeenCalledTimes(1);

    // DB audit log insert fails after Google already accepted the $50 -> $0.50 stop: NEVER rolls back up to $50!
    mockGoogle.updateBudget.mockClear();
    mockGoogle.updateBudget.mockResolvedValueOnce({ success: true, dailyBudget: 0.5, previousDailyBudget: 50 });
    mockDbRows.failNextLogInsert = true;
    await expect(budgetManager.setMode('c-route', 'stop', 'Capacity stop', {
      requireLivePush: true,
      requireActive: true,
      trigger: 'auto',
      allowSameModeReconcile: true,
      preventRaise: true,
      verifyReadback: true,
    })).rejects.toMatchObject({ code: 'live_stop_unverified', stopPending: true });
    expect(rollbackSpy).not.toHaveBeenCalled();
    expect(mockGoogle.updateBudget).toHaveBeenCalledTimes(1);
    rollbackSpy.mockRestore();
  });

  test('expired-hold sweep never touches a route-fill-marked campaign in listCapacityCampaigns or releaseExpiredNonAutomatedHolds', async () => {
    const routeHeld = makeCampaign({
      id: 'c-route-held',
      campaign_type: 'PERFORMANCE_MAX',
      budget_mode: 'stop',
      daily_budget_current: 0.5,
      metadata: { route_line: 'pest', budget_hold: { mode: 'stop', until: '2026-11-01' } },
    });
    mockDbRows.campaigns = [routeHeld];
    await budgetManager.listCapacityCampaigns();
    expect(budgetManager._expiredNonAutomatedHolds).toEqual([]);

    const out = await budgetManager.releaseExpiredNonAutomatedHolds([routeHeld], new Date('2026-11-23T15:00:00Z'), '2026-11-23');
    expect(out).toEqual({ changed: 0, failed: 0 });
    expect(mockGoogle.updateBudget).not.toHaveBeenCalled();
    expect(mockDbRows.updates).toHaveLength(0);
  });

  test('pauseCampaignEmergency overrides active holds, pauses on Google with read-back, updates DB + log, and never re-enables on error', async () => {
    mockDbRows.campaigns = [makeCampaign({
      metadata: { route_line: 'pest', budget_hold: { mode: 'base', until: '2026-12-31' } },
    })];
    const res = await budgetManager.pauseCampaignEmergency('c-route', 'Monthly cap reached', { trigger: 'auto' });
    expect(res).toMatchObject({ status: 'paused', googleAdsUpdated: true, verified: true, noop: false });
    expect(mockGoogle.pauseCampaign).toHaveBeenCalledWith('24535212382', { verifyReadback: true });
    expect(mockDbRows.updates[0].patch).toMatchObject({ status: 'paused' });
    expect(mockDbRows.logs[0]).toMatchObject({ campaign_id: 'c-route', new_mode: 'paused', google_ads_updated: true });

    // Refuses non-route-fill campaign
    mockDbRows.campaigns = [makeCampaign({ id: 'c-normal', metadata: {} })];
    await expect(budgetManager.pauseCampaignEmergency('c-normal', 'CPA guard')).rejects.toThrow(/route-fill/i);

    // On DB persist error after Google already paused: throws live_pause_persist_failed and NEVER calls enableCampaign!
    mockDbRows.campaigns = [makeCampaign()];
    mockDbRows.failNextLogInsert = true;
    await expect(budgetManager.pauseCampaignEmergency('c-route', 'CPA guard'))
      .rejects.toMatchObject({ code: 'live_pause_persist_failed', googlePaused: true });
    expect(mockGoogle.enableCampaign).not.toHaveBeenCalled();
  });

  test('setMode caps base recovery at restoreCeilingDollars and refuses recovery on live_budget_mismatch', async () => {
    mockDbRows.campaigns = [makeCampaign({ budget_mode: 'stop', daily_budget_base: 30, daily_budget_current: 0.3 })];
    mockGoogle.updateBudget.mockResolvedValueOnce({ success: true, dailyBudget: 10, previousDailyBudget: 0.3 });

    const res = await budgetManager.setMode('c-route', 'base', 'Route recovery', {
      requireLivePush: true,
      requireActive: true,
      trigger: 'auto',
      allowSameModeReconcile: true,
      verifyReadback: true,
      restoreCeilingDollars: 10,
      expectedLiveBudgetDollars: 0.3,
    });
    expect(res).toMatchObject({ newMode: 'base', newBudget: 10, previousDailyBudget: 0.3, googleAdsUpdated: true });
    expect(mockGoogle.updateBudget).toHaveBeenCalledWith('24535212382', 10, { verifyReadback: true, expectedBudgetDollars: 0.3 });

    // Intervening owner edit ($0.30 -> $5.00) returns mismatch -> throws live_budget_mismatch with zero DB updates
    mockDbRows.campaigns = [makeCampaign({ budget_mode: 'stop', daily_budget_base: 30, daily_budget_current: 0.3 })];
    mockDbRows.updates = [];
    mockGoogle.updateBudget.mockResolvedValueOnce({ success: false, noop: true, mismatch: true, dailyBudget: 5, previousDailyBudget: 5 });
    await expect(budgetManager.setMode('c-route', 'base', 'Route recovery', {
      requireLivePush: true,
      requireActive: true,
      trigger: 'auto',
      allowSameModeReconcile: true,
      verifyReadback: true,
      restoreCeilingDollars: 10,
      expectedLiveBudgetDollars: 0.3,
    })).rejects.toMatchObject({ code: 'live_budget_mismatch', observedBudget: 5 });
    expect(mockDbRows.updates).toHaveLength(0);
  });

  test('setMode atomically stamps/clears metadata.route_fill_stop and attaches previousDailyBudget on stopPending readback failure', async () => {
    // 1) Stop with routeFillStopAnchor atomically writes metadata.route_fill_stop inside the ad_campaigns update!
    mockDbRows.campaigns = [makeCampaign({ budget_mode: 'base', daily_budget_base: 30, daily_budget_current: 10 })];
    mockGoogle.updateBudget.mockResolvedValueOnce({ success: true, dailyBudget: 0.3, previousDailyBudget: 10 });
    await budgetManager.setMode('c-route', 'stop', 'Route stop', {
      requireLivePush: true, requireActive: true, trigger: 'auto', allowSameModeReconcile: true,
      preventRaise: true, verifyReadback: true, routeFillStopAnchor: { nowIso: '2026-12-21T17:00:00.000Z', stoppedAt: '2026-12-21T17:00:00.000Z' },
    });
    const stampedMeta = JSON.parse(mockDbRows.updates[0].patch.metadata);
    expect(stampedMeta.route_fill_stop).toEqual({
      stoppedAt: '2026-12-21T17:00:00.000Z',
      restoreCeilingCents: 1000,
      appliedStopCents: 30,
    });

    // 2) Base recovery atomically clears metadata.route_fill_stop!
    mockDbRows.updates = [];
    mockDbRows.campaigns = [makeCampaign({
      budget_mode: 'stop', daily_budget_base: 30, daily_budget_current: 0.3,
      metadata: { route_line: 'pest', route_fill_stop: stampedMeta.route_fill_stop },
    })];
    mockGoogle.updateBudget.mockResolvedValueOnce({ success: true, dailyBudget: 10, previousDailyBudget: 0.3 });
    await budgetManager.setMode('c-route', 'base', 'Route recover', {
      requireLivePush: true, requireActive: true, trigger: 'auto', allowSameModeReconcile: true,
      verifyReadback: true, restoreCeilingDollars: 10, expectedLiveBudgetDollars: 0.3, routeFillStopAnchor: true,
    });
    expect(JSON.parse(mockDbRows.updates[0].patch.metadata).route_fill_stop).toBeUndefined();

    // 3) Readback failure on preventRaise stop attaches previousDailyBudget & attemptedBudget onto stopPending error!
    mockDbRows.campaigns = [makeCampaign({ budget_mode: 'base', daily_budget_base: 30, daily_budget_current: 10 })];
    mockGoogle.updateBudget.mockResolvedValueOnce({ success: false, mutated: true, readbackFailed: true, previousDailyBudget: 10 });
    await expect(budgetManager.setMode('c-route', 'stop', 'Route stop', {
      requireLivePush: true, requireActive: true, trigger: 'auto', allowSameModeReconcile: true,
      preventRaise: true, verifyReadback: true,
    })).rejects.toMatchObject({ code: 'live_push_readback_failed', stopPending: true, previousDailyBudget: 10, attemptedBudget: 0.3 });

    // 4) Timed stop hold on a route-fill campaign stamps route_fill_stop, and requireRouteLine rejects changed route_line or spent mode under lock!
    mockDbRows.updates = [];
    mockDbRows.campaigns = [makeCampaign({ budget_mode: 'base', daily_budget_base: 30, daily_budget_current: 12 })];
    mockGoogle.updateBudget.mockResolvedValueOnce({ success: true, dailyBudget: 0.3, previousDailyBudget: 12 });
    await budgetManager.setMode('c-route', 'stop', 'Owner timed stop hold', {
      requireLivePush: true, requireActive: true, trigger: 'manual',
      hold: { mode: 'stop', until: '2026-12-25', reason: 'vacation' },
    });
    expect(JSON.parse(mockDbRows.updates[0].patch.metadata).route_fill_stop).toMatchObject({ restoreCeilingCents: 1200, appliedStopCents: 30 });

    mockDbRows.campaigns = [makeCampaign({ budget_mode: 'spent', daily_budget_base: 30, daily_budget_current: 0.3 })];
    await expect(budgetManager.setMode('c-route', 'base', 'Auto recover', {
      requireLivePush: true, requireActive: true, trigger: 'auto', requireRouteLine: 'pest',
    })).rejects.toMatchObject({ code: 'campaign_spent_mode' });

    mockDbRows.campaigns = [makeCampaign({ budget_mode: 'stop', metadata: { route_line: 'lawn' } })];
    await expect(budgetManager.setMode('c-route', 'base', 'Auto recover', {
      requireLivePush: true, requireActive: true, trigger: 'auto', requireRouteLine: 'pest',
    })).rejects.toMatchObject({ code: 'route_line_changed' });

    mockDbRows.campaigns = [makeCampaign({
      budget_mode: 'stop',
      metadata: { route_line: 'pest', route_fill_stop: { stoppedAt: '2026-12-22T10:00:00.000Z', restoreCeilingCents: 500, appliedStopCents: 30 } },
    })];
    await expect(budgetManager.setMode('c-route', 'base', 'Auto recover', {
      requireLivePush: true, requireActive: true, trigger: 'auto', requireRouteLine: 'pest',
      expectedStopAt: '2026-12-10T10:00:00.000Z', restoreCeilingDollars: 30,
    })).rejects.toMatchObject({ code: 'stop_anchor_changed' });

    // Missing metadata.route_fill_stop under lock ALSO rejects expectedStopAt recovery!
    mockDbRows.campaigns = [makeCampaign({ budget_mode: 'stop', metadata: { route_line: 'pest' } })];
    await expect(budgetManager.setMode('c-route', 'base', 'Auto recover', {
      requireLivePush: true, requireActive: true, trigger: 'auto', requireRouteLine: 'pest',
      expectedStopAt: '2026-12-10T10:00:00.000Z', restoreCeilingDollars: 30,
    })).rejects.toMatchObject({ code: 'stop_anchor_changed' });

    // Renewing an already-stopped $0.30 timed hold preserves original $12 ceiling and original stoppedAt!
    mockDbRows.updates = [];
    mockDbRows.campaigns = [makeCampaign({
      budget_mode: 'stop', daily_budget_base: 30, daily_budget_current: 0.3,
      metadata: { route_line: 'pest', route_fill_stop: { stoppedAt: '2026-12-20T10:00:00.000Z', restoreCeilingCents: 1200, appliedStopCents: 30 } },
    })];
    mockGoogle.updateBudget.mockResolvedValueOnce({ success: true, dailyBudget: 0.3, previousDailyBudget: 0.3 });
    await budgetManager.setMode('c-route', 'stop', 'Renew stop hold', {
      requireLivePush: true, requireActive: true, trigger: 'manual',
      hold: { mode: 'stop', until: '2026-12-30', reason: 'extended' },
    });
    expect(JSON.parse(mockDbRows.updates[0].patch.metadata).route_fill_stop).toEqual({
      stoppedAt: '2026-12-20T10:00:00.000Z', restoreCeilingCents: 1200, appliedStopCents: 30,
    });

    // Explicit manual stop clears prior route_fill_stop anchor, and owner base hold gets full $30 base (not capped by automatic recovery ceiling)!
    mockDbRows.updates = [];
    mockDbRows.campaigns = [makeCampaign({
      budget_mode: 'stop', daily_budget_base: 30, daily_budget_current: 0.3,
      metadata: { route_line: 'pest', route_fill_stop: { stoppedAt: '2026-12-20T10:00:00.000Z', restoreCeilingCents: 1000, appliedStopCents: 30 } },
    })];
    mockGoogle.updateBudget.mockResolvedValueOnce({ success: true, dailyBudget: 0.3, previousDailyBudget: 0.3 });
    await budgetManager.setMode('c-route', 'stop', 'Manual stop', { trigger: 'manual' });
    expect(JSON.parse(mockDbRows.updates[0].patch.metadata).route_fill_stop).toBeUndefined();

    mockDbRows.updates = [];
    mockDbRows.campaigns = [makeCampaign({
      budget_mode: 'stop', daily_budget_base: 30, daily_budget_current: 0.3,
      metadata: { route_line: 'pest', route_fill_stop: { stoppedAt: '2026-12-20T10:00:00.000Z', restoreCeilingCents: 1000, appliedStopCents: 30 } },
    })];
    mockGoogle.updateBudget.mockResolvedValueOnce({ success: true, dailyBudget: 30, previousDailyBudget: 0.3 });
    const ownerBaseHold = await budgetManager.setMode('c-route', 'base', 'Owner base hold', {
      requireLivePush: true, requireActive: true, trigger: 'manual',
      hold: { mode: 'base', until: '2026-12-30', reason: 'promo' },
    });
    expect(ownerBaseHold.newBudget).toBe(30);
    expect(JSON.parse(mockDbRows.updates[0].patch.metadata).route_fill_stop).toBeUndefined();
  });
});
