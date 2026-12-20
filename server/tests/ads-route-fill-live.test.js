// Once-daily safe live push for Google Ads Route Fill (GATE_ADS_ROUTE_FILL_LIVE + GATE_ADS_BUDGET_LIVE_PUSH).

jest.mock('../services/logger', () => ({ error: jest.fn(), warn: jest.fn(), info: jest.fn() }));
const mockRaiseAdminAlert = jest.fn(async () => ({ id: 'alert-1' }));
jest.mock('../services/admin-alert-compose', () => ({ raiseAdminAlert: mockRaiseAdminAlert }));

const mockBuild = jest.fn();
const mockLoadInput = jest.fn();
jest.mock('../services/ads/route-areas', () => ({
  LINES: { pest: 'general', lawn: 'lawn' },
  CORE_CORRIDOR_AREAS: ['bradenton_west', 'north_river', 'ranch', 'sarasota', 'university'],
  buildRouteAreas: mockBuild,
  loadRouteAreasInput: mockLoadInput,
}));

const mockGoogle = {
  readCampaignGeoTargets: jest.fn(),
  findPostalGeoTargets: jest.fn(),
  syncCampaignZipTargets: jest.fn(),
  updateBudget: jest.fn(),
};
jest.mock('../services/ads/google-ads', () => mockGoogle);

const mockBudgetManager = {
  MAX_DAILY_BUDGET: 1000,
  setMode: jest.fn(),
  pauseCampaignEmergency: jest.fn(),
  activeBudgetHold: jest.fn((metadata, todayEt) => {
    const m = typeof metadata === 'string' ? JSON.parse(metadata) : metadata;
    const hold = m?.budget_hold;
    if (!hold || (hold.mode !== 'base' && hold.mode !== 'stop')) return null;
    if (typeof hold.until !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(hold.until) || hold.until < todayEt) return null;
    return hold;
  }),
};
jest.mock('../services/ads/budget-manager', () => mockBudgetManager);

const mockFeatureGates = {
  adsRouteFillLive: jest.fn(),
  isEnabled: jest.fn(),
};
jest.mock('../config/feature-gates', () => mockFeatureGates);

jest.mock('../models/db', () => jest.fn(() => { throw new Error('the tests pass their own connection'); }));

const logger = require('../services/logger');
const routeFill = require('../services/ads/route-fill');

const NOW = new Date('2026-11-23T15:00:03Z'); // 10:00 AM ET, Monday Nov 23, 2026
const MIDNIGHT_ET = new Date('2026-11-23T07:00:03Z'); // 2:00 AM ET, Monday Nov 23, 2026
const SIX_AM_ET = new Date('2026-11-23T11:00:03Z'); // 6:00 AM ET, Monday Nov 23, 2026
const LATER_SAME_DAY = new Date('2026-11-23T19:00:03Z'); // 2:00 PM ET, Monday Nov 23, 2026
const NEXT_DAY = new Date('2026-11-24T15:00:03Z'); // 10:00 AM ET, Tuesday Nov 24, 2026
const NEXT_WEEK = new Date('2026-11-30T15:00:03Z'); // 10:00 AM ET, Monday Nov 30, 2026 (+7 days)

const campaign = (over = {}) => ({
  id: 'c-pest',
  campaign_name: 'Waves Fill - Pest (route)',
  platform: 'google_ads',
  campaign_type: '2',
  platform_campaign_id: '24535212382',
  status: 'active',
  budget_mode: 'stop',
  daily_budget_base: 50,
  daily_budget_current: 0.5,
  metadata: { route_line: 'pest' },
  ...over,
});

const record = ({ pest = ['34202', '34211'], lawn = [], tick = '2026-11-23T10' } = {}) => ({
  at: NOW.toISOString(),
  tick,
  dates: ['2026-11-23', '2026-11-24'],
  lines: {
    pest: { card_line: 'general', zips: pest, areas: pest.length ? ['ranch'] : [] },
    lawn: { card_line: 'lawn', zips: lawn, areas: lawn.length ? ['north_river'] : [] },
  },
});

const location = (geoId) => ({
  resourceName: `customers/1/campaignCriteria/24535212382~${geoId}`,
  type: 'LOCATION',
  geoId: String(geoId),
});
const shows = (targets, over = {}) => ({ search: true, presenceOnly: true, targets, ...over });

function fakeConn({
  campaigns = [campaign()],
  lockedCampaigns = null,
  settings = {},
  failReadKey = null,
  spendRows = [],
  monthlySpendRows = null,
  attrRows = [],
  claimedAttrRows = [],
  leadRows = [],
  customerRows = [],
  invoiceRows = [],
  visitRows = [],
  bridgedCallRows = [],
  jobHealthRows = [
    { job_name: 'google-ads-sync', last_status: 'success', last_success_at: NOW.toISOString() },
    { job_name: 'google-lsa-sync', last_status: 'success', last_success_at: NOW.toISOString() },
  ],
  failSpend = false,
} = {}) {
  const store = { ...settings };
  const table = (target) => (name) => {
    if (name === 'ad_campaigns') {
      const filters = {};
      let platformFilter = null;
      let nameFilter = null;
      const filterRows = () => campaigns.filter((c) => (
        (!platformFilter || platformFilter.includes(c.platform))
        && (!nameFilter || String(c.campaign_name || '').toLowerCase() === String(nameFilter).toLowerCase())
      ));
      const b = {
        where: (a, v) => {
          if (typeof a === 'object') Object.assign(filters, a);
          else {
            filters[a] = v;
            if (a === 'platform') platformFilter = [v];
          }
          return b;
        },
        whereIn: (col, vals) => { if (col === 'platform') platformFilter = vals; return b; },
        whereRaw: (_sql, args) => { if (args?.[0]) nameFilter = args[0]; return b; },
        forUpdate: () => b,
        first: () => {
          const source = lockedCampaigns || campaigns;
          const found = source.find((c) => Object.entries(filters).every(([k, v]) => c[k] === v));
          return Promise.resolve(found ? { ...found } : null);
        },
        select: () => Promise.resolve(filterRows()),
        then: (resolve, reject) => Promise.resolve(filterRows()).then(resolve, reject),
      };
      return b;
    }
    if (name === 'ad_performance_daily') {
      let isMonthly = false;
      const b = {
        where: () => b,
        whereIn: () => { isMonthly = true; return b; },
        select: () => {
          if (failSpend) return Promise.reject(new Error('spend read failed'));
          return Promise.resolve(isMonthly && monthlySpendRows !== null ? monthlySpendRows : spendRows);
        },
      };
      return b;
    }
    if (name === 'ad_service_attribution') {
      let whereInLeadIds = false;
      const b = {
        where: () => b,
        orWhere: () => b,
        whereNull: () => b,
        whereRaw: () => b,
        whereIn: (col) => { if (col === 'lead_id') whereInLeadIds = true; return b; },
        select: () => Promise.resolve(whereInLeadIds ? claimedAttrRows : attrRows),
      };
      return b;
    }
    if (name === 'leads') {
      const b = { whereIn: () => b, whereNull: () => b, select: () => Promise.resolve(leadRows) };
      return b;
    }
    if (name === 'customers') {
      const b = { whereIn: () => b, select: () => Promise.resolve(customerRows) };
      return b;
    }
    if (name === 'invoices') {
      const b = { whereIn: () => b, where: () => b, whereNull: () => b, select: () => Promise.resolve(invoiceRows) };
      return b;
    }
    if (name === 'scheduled_services') {
      const b = {
        whereIn: () => b,
        where: () => b,
        whereNull: () => b,
        whereNot: () => b,
        orWhere: () => b,
        orWhereNotIn: () => b,
        whereRaw: () => b,
        modify: () => b,
        select: () => Promise.resolve(visitRows),
      };
      return b;
    }
    if (name === 'call_log') {
      const b = {
        modify: () => b,
        where: () => b,
        whereNull: () => b,
        whereNotNull: () => b,
        whereRaw: () => b,
        select: () => Promise.resolve(bridgedCallRows),
      };
      return b;
    }
    if (name === 'job_health') {
      let requestedJobs = null;
      const b = {
        whereIn: (_col, jobs) => { requestedJobs = jobs; return b; },
        select: () => Promise.resolve(requestedJobs ? jobHealthRows.filter((r) => requestedJobs.includes(r.job_name)) : jobHealthRows),
      };
      return b;
    }
    if (name === 'system_settings') {
      return {
        where: ({ key }) => ({
          first: () => {
            if (key === failReadKey) return Promise.reject(new Error('lock read failed'));
            return Promise.resolve(key in target ? { key, value: target[key] } : null);
          },
        }),
        insert: (row) => ({
          onConflict: () => ({
            merge: () => {
              target[row.key] = row.value;
              return Promise.resolve();
            },
          }),
        }),
      };
    }
    throw new Error(`Unexpected table in test: ${name}`);
  };
  const conn = table(store);
  conn.transaction = async (fn) => {
    const draft = { ...store };
    const out = await fn(table(draft));
    Object.assign(store, draft);
    return out;
  };
  return { conn, store };
}

const saved = (store, key) => JSON.parse(store[key]);

beforeEach(() => {
  jest.clearAllMocks();
  mockFeatureGates.adsRouteFillLive.mockReturnValue(true);
  mockFeatureGates.isEnabled.mockImplementation((key) => key === 'adsBudgetLivePush');
  mockLoadInput.mockResolvedValue({ the: 'input' });
  mockBuild.mockReturnValue(record());
  mockGoogle.findPostalGeoTargets.mockResolvedValue({ 34202: '9012001', 34211: '9012002' });
  mockGoogle.readCampaignGeoTargets.mockResolvedValue(shows([location(9012001), location(9012777)]));
  mockGoogle.syncCampaignZipTargets.mockResolvedValue({ ok: true, added: 1, removed: 1 });
  mockGoogle.updateBudget.mockResolvedValue({ success: true });
  mockBudgetManager.setMode.mockResolvedValue({ googleAdsUpdated: true });
  mockBudgetManager.pauseCampaignEmergency.mockResolvedValue({ status: 'paused', googleAdsUpdated: true, verified: true, noop: false });
});

describe('route-fill live push gating', () => {
  test('GATE_ADS_ROUTE_FILL_LIVE off is 100% shadow record-only with zero writes', async () => {
    mockFeatureGates.adsRouteFillLive.mockReturnValue(false);
    const { conn, store } = fakeConn();
    const out = await routeFill.recordRun({ now: NOW, conn });

    expect(mockGoogle.syncCampaignZipTargets).not.toHaveBeenCalled();
    expect(mockGoogle.updateBudget).not.toHaveBeenCalled();
    expect(mockBudgetManager.setMode).not.toHaveBeenCalled();
    expect(store[routeFill.LAST_PUSH_DATE_KEY]).toBeUndefined();
    expect(saved(store, routeFill.LAST_KEY).mode).toBe('shadow');
    expect(out.campaigns[0].push).toBeUndefined();
    expect(out.campaigns[0].push_skipped).toBeUndefined();
  });

  test('disabling GATE_ADS_BUDGET_LIVE_PUSH also kills route-fill live pushes', async () => {
    mockFeatureGates.isEnabled.mockReturnValue(false);
    const { conn, store } = fakeConn();
    await routeFill.recordRun({ now: NOW, conn });

    expect(mockGoogle.syncCampaignZipTargets).not.toHaveBeenCalled();
    expect(mockBudgetManager.setMode).not.toHaveBeenCalled();
    expect(saved(store, routeFill.LAST_KEY).mode).toBe('shadow');
  });
});

describe('route-fill live push guards and flows', () => {
  test('paused campaign is never pushed or unpaused (push_skipped: campaign_not_active)', async () => {
    const { conn, store } = fakeConn({ campaigns: [campaign({ status: 'paused' })] });
    const out = await routeFill.recordRun({ now: NOW, conn });

    expect(out.campaigns[0].push_skipped).toBe('campaign_not_active');
    expect(out.campaigns[0].push).toEqual({ attempted: false, skipped: 'campaign_not_active' });
    expect(mockGoogle.syncCampaignZipTargets).not.toHaveBeenCalled();
    expect(mockBudgetManager.setMode).not.toHaveBeenCalled();
    expect(store[routeFill.LAST_PUSH_DATE_KEY]).toBeUndefined();
  });

  test('active campaign happy path: syncs ZIPs first, then sets base budget, stamps daily lock', async () => {
    const order = [];
    mockGoogle.syncCampaignZipTargets.mockImplementation(async () => {
      order.push('geo');
      return { ok: true, added: 1, removed: 1 };
    });
    mockBudgetManager.setMode.mockImplementation(async () => {
      order.push('budget');
      return { googleAdsUpdated: true };
    });

    const { conn, store } = fakeConn();
    const out = await routeFill.recordRun({ now: NOW, conn });

    expect(order).toEqual(['geo', 'budget']);
    expect(mockGoogle.syncCampaignZipTargets).toHaveBeenCalledWith('24535212382', {
      addGeoIds: ['9012002'],
      removeResourceNames: ['customers/1/campaignCriteria/24535212382~9012777'],
      verifyReadback: true,
    });
    expect(mockBudgetManager.setMode).toHaveBeenCalledWith(
      'c-pest',
      'base',
      expect.stringContaining('Route rule: pest room'),
      {
        requireLivePush: true,
        requireActive: true,
        trigger: 'auto',
        allowSameModeReconcile: true,
        respectActiveHold: true,
        holdCheckDate: '2026-11-23',
        verifyReadback: true,
      },
    );
    expect(out.campaigns[0].push).toEqual({
      attempted: true,
      ok: true,
      date_et: '2026-11-23',
      geo: { added: 1, removed: 1 },
      budget: { changed: true, mode: 'base', amount: 50 },
    });
    expect(saved(store, routeFill.LAST_PUSH_DATE_KEY)).toEqual({ 'c-pest': '2026-11-23' });
    expect(saved(store, routeFill.LAST_KEY).mode).toBe('live');
    expect(saved(store, routeFill.HISTORY_KEY)[0].campaigns[0].push).toMatchObject({ ok: true, date_et: '2026-11-23' });
  });

  test('routine base/ZIP pushes respect 7-day weekly cooldown and 6 AM ET window', async () => {
    const { conn, store } = fakeConn();

    // 2:00 AM ET (before 6:00 AM ET sync) -> skips routine base/ZIP push without stamping cooldown.
    const midnight = await routeFill.recordRun({ now: MIDNIGHT_ET, conn });
    expect(midnight.campaigns[0].push_skipped).toBe('outside_push_window');
    expect(mockGoogle.syncCampaignZipTargets).not.toHaveBeenCalled();
    expect(mockBudgetManager.setMode).not.toHaveBeenCalled();
    expect(store[routeFill.LAST_PUSH_DATE_KEY]).toBeUndefined();

    // 6:00 AM ET -> routine push runs and stamps cooldown date.
    await routeFill.recordRun({ now: SIX_AM_ET, conn });
    expect(mockGoogle.syncCampaignZipTargets).toHaveBeenCalledTimes(1);
    expect(mockBudgetManager.setMode).toHaveBeenCalledTimes(1);

    jest.clearAllMocks();
    mockFeatureGates.adsRouteFillLive.mockReturnValue(true);
    mockFeatureGates.isEnabled.mockImplementation((key) => key === 'adsBudgetLivePush');
    mockLoadInput.mockResolvedValue({ the: 'input' });
    mockBuild.mockReturnValue(record({ tick: '2026-11-23T14' }));
    mockGoogle.findPostalGeoTargets.mockResolvedValue({ 34202: '9012001', 34211: '9012002' });
    mockGoogle.readCampaignGeoTargets.mockResolvedValue(shows([location(9012001), location(9012777)]));

    // Same day AND next day (+1 < 7, with fresh daily sync health) are both blocked by weekly_cooldown.
    const second = await routeFill.recordRun({ now: LATER_SAME_DAY, conn });
    expect(second.campaigns[0].push_skipped).toBe('weekly_cooldown');
    const nextDayConn = fakeConn({
      settings: store,
      jobHealthRows: [
        { job_name: 'google-ads-sync', last_status: 'success', last_success_at: NEXT_DAY.toISOString() },
        { job_name: 'google-lsa-sync', last_status: 'success', last_success_at: NEXT_DAY.toISOString() },
      ],
    });
    const nextDay = await routeFill.recordRun({ now: NEXT_DAY, conn: nextDayConn.conn });
    expect(nextDay.campaigns[0].push_skipped).toBe('weekly_cooldown');
    expect(mockGoogle.syncCampaignZipTargets).not.toHaveBeenCalled();
    expect(mockBudgetManager.setMode).not.toHaveBeenCalled();

    // +7 ET calendar days (with fresh daily sync health) is allowed to push again.
    mockBuild.mockReturnValue(record({ tick: '2026-11-30T10' }));
    mockGoogle.syncCampaignZipTargets.mockResolvedValue({ ok: true, added: 1, removed: 1 });
    mockBudgetManager.setMode.mockResolvedValue({ googleAdsUpdated: true });
    const nextWeekConn = fakeConn({
      settings: store,
      jobHealthRows: [
        { job_name: 'google-ads-sync', last_status: 'success', last_success_at: NEXT_WEEK.toISOString() },
        { job_name: 'google-lsa-sync', last_status: 'success', last_success_at: NEXT_WEEK.toISOString() },
      ],
    });
    const nextWeek = await routeFill.recordRun({ now: NEXT_WEEK, conn: nextWeekConn.conn });
    expect(nextWeek.campaigns[0].push).toMatchObject({ attempted: true, ok: true, date_et: '2026-11-30' });
    expect(saved(nextWeekConn.store, routeFill.LAST_PUSH_DATE_KEY)).toEqual({ 'c-pest': '2026-11-30' });
  });

  test('no-op suppression: matching ZIPs and base budget perform zero writes and do not stamp daily lock', async () => {
    mockGoogle.readCampaignGeoTargets.mockResolvedValue(shows([location(9012001), location(9012002)]));
    const { conn, store } = fakeConn({
      campaigns: [campaign({ budget_mode: 'base', daily_budget_base: 50, daily_budget_current: 50 })],
    });
    const out = await routeFill.recordRun({ now: NOW, conn });

    expect(out.campaigns[0].push_skipped).toBe('no_change');
    expect(mockGoogle.syncCampaignZipTargets).not.toHaveBeenCalled();
    expect(mockBudgetManager.setMode).not.toHaveBeenCalled();
    expect(mockGoogle.updateBudget).not.toHaveBeenCalled();
    expect(store[routeFill.LAST_PUSH_DATE_KEY]).toBeUndefined();
  });

  test('stop mode (0 ZIPs): lowers to 1% floor without ever emptying locations', async () => {
    mockBuild.mockReturnValue(record({ pest: [] }));
    mockGoogle.readCampaignGeoTargets.mockResolvedValue(shows([location(9012001)]));
    const { conn, store } = fakeConn({
      campaigns: [campaign({ budget_mode: 'base', daily_budget_base: 50, daily_budget_current: 50 })],
    });
    const out = await routeFill.recordRun({ now: NOW, conn });

    expect(mockGoogle.syncCampaignZipTargets).not.toHaveBeenCalled();
    expect(mockBudgetManager.setMode).toHaveBeenCalledWith(
      'c-pest',
      'stop',
      expect.stringContaining('no pest technician with room'),
      {
        requireLivePush: true,
        requireActive: true,
        trigger: 'auto',
        allowSameModeReconcile: true,
        respectActiveHold: true,
        holdCheckDate: '2026-11-23',
        verifyReadback: true,
        preventRaise: true,
      },
    );
    expect(out.campaigns[0].push).toMatchObject({
      attempted: true,
      ok: true,
      geo: { added: 0, removed: 0 },
      budget: { changed: true, mode: 'stop', amount: 0.5 },
    });
    expect(saved(store, routeFill.LAST_PUSH_DATE_KEY)).toEqual({ 'c-pest': '2026-11-23' });
  });

  test('stop mode when already at 1% floor is a no-op with zero writes', async () => {
    mockBuild.mockReturnValue(record({ pest: [] }));
    mockGoogle.readCampaignGeoTargets.mockResolvedValue(shows([location(9012001)]));
    const { conn } = fakeConn({
      campaigns: [campaign({ budget_mode: 'stop', daily_budget_base: 50, daily_budget_current: 0.5 })],
    });
    const out = await routeFill.recordRun({ now: NOW, conn });

    expect(out.campaigns[0].push_skipped).toBe('no_change');
    expect(mockGoogle.syncCampaignZipTargets).not.toHaveBeenCalled();
    expect(mockBudgetManager.setMode).not.toHaveBeenCalled();
  });

  test('geo sync failure fails closed: does NOT raise budget, does NOT stamp daily lock, does NOT throw', async () => {
    mockGoogle.syncCampaignZipTargets.mockResolvedValue(null);
    const { conn, store } = fakeConn();
    const out = await routeFill.recordRun({ now: NOW, conn });

    expect(mockGoogle.syncCampaignZipTargets).toHaveBeenCalledTimes(1);
    expect(mockBudgetManager.setMode).not.toHaveBeenCalled();
    expect(mockGoogle.updateBudget).not.toHaveBeenCalled();
    expect(out.campaigns[0].push).toEqual({
      attempted: true,
      ok: false,
      step: 'geo_targets',
      error: 'Google Ads location update failed',
    });
    expect(store[routeFill.LAST_PUSH_DATE_KEY]).toBeUndefined();
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('geo target sync failed'));
  });

  test('problem campaign (Presence-or-Interest or non-Search) is refused with zero writes', async () => {
    mockGoogle.readCampaignGeoTargets.mockResolvedValue(shows([location(9012001)], { presenceOnly: false }));
    const { conn, store } = fakeConn();
    const out = await routeFill.recordRun({ now: NOW, conn });

    expect(out.problems).toHaveLength(1);
    expect(out.campaigns[0].push_skipped).toBe('preflight_failed');
    expect(mockGoogle.syncCampaignZipTargets).not.toHaveBeenCalled();
    expect(mockBudgetManager.setMode).not.toHaveBeenCalled();
    expect(store[routeFill.LAST_PUSH_DATE_KEY]).toBeUndefined();
  });

  test('non-Search campaign is refused even on stop day with zero writes', async () => {
    mockBuild.mockReturnValue(record({ pest: [] }));
    mockGoogle.readCampaignGeoTargets.mockResolvedValue(shows([location(9012001)], { search: false }));
    const { conn } = fakeConn({
      campaigns: [campaign({ budget_mode: 'base', daily_budget_base: 50, daily_budget_current: 50 })],
    });
    const out = await routeFill.recordRun({ now: NOW, conn });

    expect(out.problems).toHaveLength(1);
    expect(out.campaigns[0].push_skipped).toBe('preflight_failed');
    expect(mockGoogle.syncCampaignZipTargets).not.toHaveBeenCalled();
    expect(mockBudgetManager.setMode).not.toHaveBeenCalled();
  });

  test('budget exceeding MAX_DAILY_BUDGET is refused with zero writes', async () => {
    const { conn } = fakeConn({
      campaigns: [campaign({ daily_budget_base: 5000, daily_budget_current: 50 })],
    });
    const out = await routeFill.recordRun({ now: NOW, conn });

    expect(out.campaigns[0].push_skipped).toBe('budget_cap_exceeded');
    expect(mockGoogle.syncCampaignZipTargets).not.toHaveBeenCalled();
    expect(mockBudgetManager.setMode).not.toHaveBeenCalled();
  });

  test('unreadable daily lock fails closed with zero writes', async () => {
    const { conn } = fakeConn({ failReadKey: routeFill.LAST_PUSH_DATE_KEY });
    const out = await routeFill.recordRun({ now: NOW, conn });

    expect(out.campaigns[0].push_skipped).toBe('daily_lock_unreadable');
    expect(mockGoogle.syncCampaignZipTargets).not.toHaveBeenCalled();
    expect(mockBudgetManager.setMode).not.toHaveBeenCalled();
  });

  test('when geo sync succeeds and budgetManager.setMode throws, daily lock IS stamped so a same-day retry never rewrites geo targets', async () => {
    mockBudgetManager.setMode.mockRejectedValue(new Error('Google Ads refused the budget update'));
    const { conn, store } = fakeConn();
    const out = await routeFill.recordRun({ now: NOW, conn });

    expect(out.campaigns[0].push).toEqual({
      attempted: true,
      ok: false,
      error: 'Google Ads refused the budget update',
    });
    expect(out.problems).toEqual([
      'Waves Fill - Pest (route): live push failed (Google Ads refused the budget update)',
    ]);
    // Geo mutation already landed on Google, so the ET daily lock must be stamped immediately.
    expect(saved(store, routeFill.LAST_PUSH_DATE_KEY)).toEqual({ 'c-pest': '2026-11-23' });
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('live push error'));

    // A second run during cooldown must be blocked by weekly_cooldown and NEVER re-run geo sync.
    jest.clearAllMocks();
    mockFeatureGates.adsRouteFillLive.mockReturnValue(true);
    mockFeatureGates.isEnabled.mockImplementation((key) => key === 'adsBudgetLivePush');
    mockLoadInput.mockResolvedValue({ the: 'input' });
    mockBuild.mockReturnValue(record({ tick: '2026-11-23T14' }));
    mockGoogle.findPostalGeoTargets.mockResolvedValue({ 34202: '9012001', 34211: '9012002' });
    mockGoogle.readCampaignGeoTargets.mockResolvedValue(shows([location(9012001), location(9012777)]));

    const retry = await routeFill.recordRun({ now: LATER_SAME_DAY, conn });
    expect(retry.campaigns[0].push_skipped).toBe('weekly_cooldown');
    expect(mockGoogle.syncCampaignZipTargets).not.toHaveBeenCalled();
    expect(mockBudgetManager.setMode).not.toHaveBeenCalled();
  });

  test('when no geo mutation ran and budgetManager.setMode throws, daily lock is NOT stamped', async () => {
    mockGoogle.readCampaignGeoTargets.mockResolvedValue(shows([location(9012001), location(9012002)]));
    mockBudgetManager.setMode.mockRejectedValue(new Error('Google Ads refused the budget update'));
    const { conn, store } = fakeConn();
    const out = await routeFill.recordRun({ now: NOW, conn });

    expect(mockGoogle.syncCampaignZipTargets).not.toHaveBeenCalled();
    expect(out.campaigns[0].push).toEqual({
      attempted: true,
      ok: false,
      error: 'Google Ads refused the budget update',
    });
    expect(store[routeFill.LAST_PUSH_DATE_KEY]).toBeUndefined();
  });

  test('active owner budget hold skips both geo sync and budget mutation (push_skipped: budget_hold)', async () => {
    const { conn, store } = fakeConn({
      campaigns: [campaign({
        metadata: { route_line: 'pest', budget_hold: { mode: 'stop', until: '2026-11-25' } },
      })],
    });
    const out = await routeFill.recordRun({ now: NOW, conn });

    expect(out.campaigns[0].push_skipped).toBe('budget_hold');
    expect(out.campaigns[0].push).toEqual({ attempted: false, skipped: 'budget_hold' });
    expect(out.problems).toEqual([]);
    expect(mockGoogle.syncCampaignZipTargets).not.toHaveBeenCalled();
    expect(mockBudgetManager.setMode).not.toHaveBeenCalled();
    expect(store[routeFill.LAST_PUSH_DATE_KEY]).toBeUndefined();
  });

  test('expired owner budget hold does not block live push', async () => {
    const { conn } = fakeConn({
      campaigns: [campaign({
        metadata: { route_line: 'pest', budget_hold: { mode: 'stop', until: '2026-11-22' } },
      })],
    });
    const out = await routeFill.recordRun({ now: NOW, conn });

    expect(out.campaigns[0].push).toMatchObject({ attempted: true, ok: true });
    expect(mockGoogle.syncCampaignZipTargets).toHaveBeenCalledTimes(1);
    expect(mockBudgetManager.setMode).toHaveBeenCalledTimes(1);
  });

  test('same-mode budget drift routes through locked budgetManager.setMode (never bare updateBudget)', async () => {
    mockGoogle.readCampaignGeoTargets.mockResolvedValue(shows([location(9012001), location(9012002)]));
    const { conn, store } = fakeConn({
      campaigns: [campaign({ budget_mode: 'base', daily_budget_base: 50, daily_budget_current: 0.5 })],
    });
    const out = await routeFill.recordRun({ now: NOW, conn });

    expect(mockGoogle.updateBudget).not.toHaveBeenCalled();
    expect(mockBudgetManager.setMode).toHaveBeenCalledWith(
      'c-pest',
      'base',
      expect.stringContaining('Route rule: pest room'),
      {
        requireLivePush: true,
        requireActive: true,
        trigger: 'auto',
        allowSameModeReconcile: true,
        respectActiveHold: true,
        holdCheckDate: '2026-11-23',
        verifyReadback: true,
      },
    );
    expect(out.campaigns[0].push).toMatchObject({
      attempted: true,
      ok: true,
      budget: { changed: true, mode: 'base', amount: 50 },
    });
    expect(saved(store, routeFill.LAST_PUSH_DATE_KEY)).toEqual({ 'c-pest': '2026-11-23' });
  });

  test('fresh owner hold committed after initial snapshot is caught under FOR UPDATE lock: neither geo sync nor budget push runs', async () => {
    const { conn, store } = fakeConn({
      campaigns: [campaign()],
      lockedCampaigns: [campaign({
        metadata: { route_line: 'pest', budget_hold: { mode: 'stop', until: '2026-11-25' } },
      })],
    });
    const out = await routeFill.recordRun({ now: NOW, conn });

    expect(out.campaigns[0].push_skipped).toBe('budget_hold');
    expect(out.campaigns[0].push).toEqual({ attempted: false, skipped: 'budget_hold' });
    expect(out.problems).toEqual([]);
    expect(mockGoogle.syncCampaignZipTargets).not.toHaveBeenCalled();
    expect(mockBudgetManager.setMode).not.toHaveBeenCalled();
    expect(mockGoogle.updateBudget).not.toHaveBeenCalled();
    expect(store[routeFill.LAST_PUSH_DATE_KEY]).toBeUndefined();
  });

  test('fresh owner hold caught inside budgetManager.setMode on budget-only push skips cleanly without stamping daily lock', async () => {
    mockGoogle.readCampaignGeoTargets.mockResolvedValue(shows([location(9012001), location(9012002)]));
    mockBudgetManager.setMode.mockResolvedValue({ skipped: 'budget_hold', updated: false, googleAdsUpdated: false });
    const { conn, store } = fakeConn();
    const out = await routeFill.recordRun({ now: NOW, conn });

    expect(mockGoogle.syncCampaignZipTargets).not.toHaveBeenCalled();
    expect(out.campaigns[0].push_skipped).toBe('budget_hold');
    expect(out.campaigns[0].push).toEqual({ attempted: false, skipped: 'budget_hold' });
    expect(out.problems).toEqual([]);
    expect(store[routeFill.LAST_PUSH_DATE_KEY]).toBeUndefined();
  });

  test('failed live push on one campaign propagates to problems while still processing remaining campaigns', async () => {
    mockBuild.mockReturnValue(record({ pest: ['34202', '34211'], lawn: ['34211'] }));
    const lawnCampaign = campaign({
      id: 'c-lawn',
      campaign_name: 'Waves Fill - Lawn (route)',
      platform_campaign_id: '24535212391',
      metadata: { route_line: 'lawn' },
    });
    mockGoogle.syncCampaignZipTargets
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ ok: true, added: 1, removed: 0 });
    mockGoogle.readCampaignGeoTargets
      .mockResolvedValueOnce(shows([location(9012001), location(9012777)]))
      .mockResolvedValueOnce(shows([]));

    const { conn, store } = fakeConn({ campaigns: [campaign(), lawnCampaign] });
    const out = await routeFill.recordRun({ now: NOW, conn });

    expect(out.problems).toEqual([
      'Waves Fill - Pest (route): live push failed (Google Ads location update failed)',
    ]);
    expect(out.campaigns[0].push).toMatchObject({ attempted: true, ok: false, step: 'geo_targets' });
    expect(out.campaigns[1].push).toMatchObject({ attempted: true, ok: true, date_et: '2026-11-23' });
    expect(saved(store, routeFill.LAST_PUSH_DATE_KEY)).toEqual({ 'c-lawn': '2026-11-23' });
  });

  test('CPA guard (>= $800 spent and > $400/won customer) triggers verified emergency pause and alerts owner', async () => {
    mockGoogle.readCampaignGeoTargets.mockResolvedValue(shows([location(9012001)]));
    const { conn } = fakeConn({
      campaigns: [campaign({ budget_mode: 'base', daily_budget_base: 50, daily_budget_current: 50 })],
      spendRows: [{ cost: '850.00' }],
      attrRows: [{ campaign_id: 'c-pest', customer_id: 'cust-1', lead_id: null, lead_date: '2026-11-10' }],
      customerRows: [{ id: 'cust-1', first_name: 'Jane', last_name: 'Buyer', phone: '+19415550199', email: 'jane@example.com' }],
      invoiceRows: [{ customer_id: 'cust-1', paid_at: '2026-11-12T15:00:00Z', created_at: '2026-11-12T15:00:00Z' }],
    });
    const out = await routeFill.recordRun({ now: NOW, conn });

    expect(out.campaigns[0]).toMatchObject({
      budget_mode: 'stop',
      zips: [],
      cpa_guard: { tripped: true, spend: 850, wonCustomers: 1, costPerWon: 850 },
      push: { attempted: true, ok: true, action: 'pause', paused: true },
    });
    expect(mockGoogle.syncCampaignZipTargets).not.toHaveBeenCalled();
    expect(mockBudgetManager.pauseCampaignEmergency).toHaveBeenCalledWith(
      'c-pest',
      expect.stringContaining('CPA guard: $850 spent with 1 won customer(s)'),
      { trigger: 'auto' },
    );
    expect(mockBudgetManager.setMode).not.toHaveBeenCalled();
    expect(mockRaiseAdminAlert).toHaveBeenCalledWith(
      'lead',
      expect.objectContaining({ action: 'Route Fill ad hit CPA guard', severity: 'needs-you', why: expect.stringContaining('paused on Google') }),
      { bell: true, dedupeKey: 'ads-route-fill:cpa-guard:c-pest:2026-11' },
    );
  });

  test('CPA emergency pause overrides an active owner budget hold and still alerts owner', async () => {
    mockGoogle.readCampaignGeoTargets.mockResolvedValue(shows([location(9012001)]));
    const { conn } = fakeConn({
      campaigns: [campaign({
        budget_mode: 'base',
        daily_budget_base: 50,
        daily_budget_current: 50,
        metadata: { route_line: 'pest', budget_hold: { mode: 'base', until: '2026-11-25' } },
      })],
      spendRows: [{ cost: '850.00' }],
    });
    const out = await routeFill.recordRun({ now: NOW, conn });

    expect(out.campaigns[0].push).toMatchObject({ attempted: true, ok: true, action: 'pause', paused: true });
    expect(mockBudgetManager.pauseCampaignEmergency).toHaveBeenCalledTimes(1);
    expect(mockBudgetManager.setMode).not.toHaveBeenCalled();
    expect(mockRaiseAdminAlert).toHaveBeenCalledTimes(1);
  });

  test('CPA guard DB error fails closed with zero live writes', async () => {
    const { conn } = fakeConn({ failSpend: true });
    const out = await routeFill.recordRun({ now: NOW, conn });

    expect(out.problems).toContain('Waves Fill - Pest (route): CPA guard check failed (spend read failed)');
    expect(out.campaigns[0].push_skipped).toBe('preflight_failed');
    expect(mockGoogle.syncCampaignZipTargets).not.toHaveBeenCalled();
    expect(mockBudgetManager.setMode).not.toHaveBeenCalled();
  });

  test('safety budget stop proceeds when Maximize Clicks CPC cap is invalid (CPA guard & 44-stop floor), while base is blocked', async () => {
    mockGoogle.readCampaignGeoTargets.mockResolvedValue(shows([location(9012001)], {
      biddingStrategyType: 'TARGET_SPEND',
      cpcBidCeilingDollars: 20,
    }));

    // 1) Base restoration / geo changes stay blocked with preflight_failed
    const baseRun = await routeFill.recordRun({
      now: NOW,
      conn: fakeConn({ campaigns: [campaign({ budget_mode: 'stop', daily_budget_base: 50, daily_budget_current: 0.5 })] }).conn,
    });
    expect(baseRun.campaigns[0].push_skipped).toBe('preflight_failed');
    expect(mockGoogle.syncCampaignZipTargets).not.toHaveBeenCalled();
    expect(mockBudgetManager.setMode).not.toHaveBeenCalled();

    // 2) 44-stop floor safety reduction still reduces budget to stop
    mockBuild.mockReturnValueOnce({
      ...record({ pest: [] }),
      pest_route_fill_window: {
        workdays: ['2026-11-23', '2026-11-24', '2026-11-25', '2026-11-26'],
        weekly_stops: 44,
        has_open_staffed_day: true,
        open_day_zips: [],
        open_day_areas: [],
      },
    });
    const floorRun = await routeFill.recordRun({
      now: NOW,
      conn: fakeConn({ campaigns: [campaign({ budget_mode: 'base', daily_budget_base: 50, daily_budget_current: 50 })] }).conn,
    });
    expect(floorRun.campaigns[0].push).toMatchObject({ attempted: true, ok: true, budget: { changed: true, mode: 'stop', amount: 0.5 } });

    // 3) CPA guard trip still triggers verified emergency pause and alerts owner
    const cpaRun = await routeFill.recordRun({
      now: NOW,
      conn: fakeConn({
        campaigns: [campaign({ budget_mode: 'base', daily_budget_base: 50, daily_budget_current: 50 })],
        spendRows: [{ cost: '850.00' }],
      }).conn,
    });
    expect(cpaRun.campaigns[0].push).toMatchObject({ attempted: true, ok: true, action: 'pause', paused: true });
    expect(mockRaiseAdminAlert).toHaveBeenCalledTimes(1);
  });

  test('live emergency pause proceeds for confirmed monthly cap even when CPA guard fails', async () => {
    mockGoogle.readCampaignGeoTargets.mockResolvedValue(shows([location(9012001)]));
    const { conn } = fakeConn({
      campaigns: [campaign({ budget_mode: 'base', daily_budget_base: 50, daily_budget_current: 50 })],
      monthlySpendRows: [{ cost: '4600.00' }],
    });
    const mixedConn = (name) => {
      if (name === 'ad_performance_daily') {
        const b = {
          where: () => b,
          whereIn: () => ({
            where: () => ({ where: () => ({ select: () => Promise.resolve([{ cost: '4600.00' }]) }) }),
          }),
          select: () => Promise.reject(new Error('cpa read failed')),
        };
        return b;
      }
      return conn(name);
    };
    const out = await routeFill.recordRun({ now: NOW, conn: mixedConn });
    expect(out.campaigns[0]).toMatchObject({
      budget_mode: 'stop',
      push: { attempted: true, ok: true, action: 'pause', paused: true },
    });
    expect(mockRaiseAdminAlert).toHaveBeenCalledWith(
      'lead',
      expect.objectContaining({ action: 'Monthly ad spend cap reached', severity: 'needs-you' }),
      expect.objectContaining({ bell: true, dedupeKey: 'ads-portfolio:monthly-cap:2026-11' }),
    );
  });

  test('raises monthly-cap alert and verifies emergency pause on Google even when local DB is already stopped at floor', async () => {
    mockGoogle.readCampaignGeoTargets.mockResolvedValue(shows([]));
    mockBudgetManager.pauseCampaignEmergency.mockResolvedValueOnce({ status: 'paused', noop: true, googleAdsUpdated: false, verified: true });
    const { conn, store } = fakeConn({
      campaigns: [campaign({ budget_mode: 'stop', daily_budget_base: 50, daily_budget_current: 0.5 })],
      monthlySpendRows: [{ cost: '4600.00' }],
    });
    const out = await routeFill.recordRun({ now: NOW, conn });
    expect(mockBudgetManager.pauseCampaignEmergency).toHaveBeenCalledWith(
      'c-pest',
      expect.stringContaining('Monthly cap guard: $4600'),
      { trigger: 'auto' },
    );
    expect(out.campaigns[0].push).toMatchObject({
      attempted: true,
      ok: true,
      action: 'pause',
      paused: true,
      budget: { changed: false, mode: 'paused', amount: 0 },
    });
    expect(store[routeFill.LAST_PUSH_DATE_KEY]).toBeUndefined();
    expect(mockRaiseAdminAlert).toHaveBeenCalledWith(
      'lead',
      expect.objectContaining({ action: 'Monthly ad spend cap reached', severity: 'needs-you' }),
      expect.objectContaining({ bell: true, dedupeKey: 'ads-portfolio:monthly-cap:2026-11' }),
    );
  });

  test('emergency CPA pause runs immediately during night and cooldown even when local DB says stop at floor', async () => {
    mockGoogle.readCampaignGeoTargets.mockResolvedValue(shows([]));
    const { conn } = fakeConn({
      campaigns: [campaign({ budget_mode: 'stop', daily_budget_base: 50, daily_budget_current: 0.5 })],
      settings: { [routeFill.LAST_PUSH_DATE_KEY]: JSON.stringify({ 'c-pest': '2026-11-23' }) },
      spendRows: [{ cost: '850.00' }],
    });
    const out = await routeFill.recordRun({ now: MIDNIGHT_ET, conn });
    expect(mockBudgetManager.pauseCampaignEmergency).toHaveBeenCalledWith(
      'c-pest',
      expect.stringContaining('CPA guard: $850'),
      { trigger: 'auto' },
    );
    expect(out.campaigns[0].push).toMatchObject({
      attempted: true,
      ok: true,
      action: 'pause',
      paused: true,
    });
    expect(mockRaiseAdminAlert).toHaveBeenCalledWith(
      'lead',
      expect.objectContaining({ action: 'Route Fill ad hit CPA guard', severity: 'needs-you' }),
      { bell: true, dedupeKey: 'ads-route-fill:cpa-guard:c-pest:2026-11' },
    );
  });

  test('same-day morning base push does not block a later monthly-cap emergency pause on the same ET date', async () => {
    mockGoogle.readCampaignGeoTargets.mockResolvedValue(shows([location(9012001)]));
    const { conn, store } = fakeConn({
      campaigns: [campaign({ budget_mode: 'base', daily_budget_base: 50, daily_budget_current: 50 })],
      monthlySpendRows: [{ cost: '1000.00' }],
    });
    const morning = await routeFill.recordRun({ now: NOW, conn });
    expect(morning.campaigns[0].push).toMatchObject({ attempted: true, ok: true });
    expect(saved(store, routeFill.LAST_PUSH_DATE_KEY)).toEqual({ 'c-pest': '2026-11-23' });

    // Later the same ET day, LSA pushes combined monthly spend over $4,500.
    jest.clearAllMocks();
    mockFeatureGates.adsRouteFillLive.mockReturnValue(true);
    mockFeatureGates.isEnabled.mockImplementation((key) => key === 'adsBudgetLivePush');
    mockLoadInput.mockResolvedValue({ the: 'input' });
    mockBuild.mockReturnValue(record({ tick: '2026-11-23T14' }));
    mockGoogle.readCampaignGeoTargets.mockResolvedValue(shows([location(9012001)]));
    mockBudgetManager.pauseCampaignEmergency.mockResolvedValue({ status: 'paused', googleAdsUpdated: true, verified: true, noop: false });
    const later = fakeConn({
      campaigns: [campaign({ budget_mode: 'base', daily_budget_base: 50, daily_budget_current: 50 })],
      settings: store,
      monthlySpendRows: [{ cost: '4550.00' }],
    });
    const out = await routeFill.recordRun({ now: LATER_SAME_DAY, conn: later.conn });
    expect(out.campaigns[0].push).toMatchObject({ attempted: true, ok: true, action: 'pause', paused: true });
    expect(mockBudgetManager.pauseCampaignEmergency).toHaveBeenCalledWith(
      'c-pest',
      expect.stringContaining('Monthly cap guard: $4550'),
      { trigger: 'auto' },
    );
  });

  test('emergency monthly-cap pause still fires when daily_budget_current is below 1% floor (pause does not raise budget)', async () => {
    const { conn } = fakeConn({
      campaigns: [campaign({ budget_mode: 'base', daily_budget_base: 100, daily_budget_current: 0.5 })],
      settings: { [routeFill.LAST_PUSH_DATE_KEY]: JSON.stringify({ 'c-pest': '2026-11-23' }) },
      monthlySpendRows: [{ cost: '4600.00' }],
    });
    const out = await routeFill.recordRun({ now: LATER_SAME_DAY, conn });
    expect(out.campaigns[0].push).toMatchObject({ attempted: true, ok: true, action: 'pause', paused: true });
    expect(mockBudgetManager.pauseCampaignEmergency).toHaveBeenCalledTimes(1);
    expect(mockBudgetManager.setMode).not.toHaveBeenCalled();
  });

  test('blocks base budget push when Google Ads or LSA spend sync failed or is stale', async () => {
    mockGoogle.readCampaignGeoTargets.mockResolvedValue(shows([location(9012001)]));
    const { conn } = fakeConn({
      campaigns: [
        campaign({ budget_mode: 'stop', daily_budget_base: 50, daily_budget_current: 0.5 }),
        { id: 'c-lsa', platform: 'google_lsa', campaign_type: null, status: 'active', metadata: {} },
      ],
      monthlySpendRows: [{ cost: '1000.00' }],
      jobHealthRows: [
        { job_name: 'google-ads-sync', last_status: 'success', last_success_at: NOW.toISOString() },
        { job_name: 'google-lsa-sync', last_status: 'failed', last_success_at: NOW.toISOString() },
      ],
    });
    const out = await routeFill.recordRun({ now: NOW, conn });
    expect(out.problems).toContain('Waves Fill - Pest (route): Monthly spend sync incomplete (google-lsa-sync)');
    expect(out.campaigns[0].push_skipped).toBe('preflight_failed');
    expect(mockBudgetManager.setMode).not.toHaveBeenCalled();
  });

  test('P0-3: transient Google location read error or Presence-or-Interest NEVER blocks emergency pause or capacity stop', async () => {
    // 1) Location read returns null + 2:00 AM ET + inside cooldown + unreadable lock -> monthly-cap emergency pause STILL executes!
    mockGoogle.readCampaignGeoTargets.mockResolvedValueOnce(null);
    const capRun = await routeFill.recordRun({
      now: MIDNIGHT_ET,
      conn: fakeConn({
        campaigns: [campaign({ budget_mode: 'base', daily_budget_base: 50, daily_budget_current: 50 })],
        failReadKey: routeFill.LAST_PUSH_DATE_KEY,
        monthlySpendRows: [{ cost: '4600.00' }],
      }).conn,
    });
    expect(capRun.campaigns[0].push).toMatchObject({ attempted: true, ok: true, action: 'pause', paused: true });
    expect(mockBudgetManager.pauseCampaignEmergency).toHaveBeenCalledWith(
      'c-pest',
      expect.stringContaining('Monthly cap guard'),
      { trigger: 'auto' },
    );

    // 2) Presence-or-Interest error + inside 7-day cooldown -> capacity stop STILL executes immediately!
    mockBudgetManager.setMode.mockClear();
    mockBuild.mockReturnValueOnce(record({ pest: [] }));
    mockGoogle.readCampaignGeoTargets.mockResolvedValueOnce(shows([location(9012001)], { presenceOnly: false }));
    const floorRun = await routeFill.recordRun({
      now: MIDNIGHT_ET,
      conn: fakeConn({
        campaigns: [campaign({ budget_mode: 'base', daily_budget_base: 50, daily_budget_current: 50 })],
        settings: { [routeFill.LAST_PUSH_DATE_KEY]: JSON.stringify({ 'c-pest': '2026-11-23' }) },
      }).conn,
    });
    expect(floorRun.campaigns[0].push).toMatchObject({ attempted: true, ok: true, budget: { changed: true, mode: 'stop', amount: 0.5 } });
    expect(mockBudgetManager.setMode).toHaveBeenCalledTimes(1);
  });

  test('P0-3: a problem on paused Lawn campaign NEVER blocks active Pest from pushing', async () => {
    mockBuild.mockReturnValue(record({ pest: ['34202', '34211'], lawn: ['34211'] }));
    const lawnPaused = campaign({
      id: 'c-lawn',
      campaign_name: 'Waves Fill - Lawn (route)',
      platform_campaign_id: '24535212391',
      status: 'paused',
      metadata: { route_line: 'lawn' },
    });
    mockGoogle.readCampaignGeoTargets
      .mockResolvedValueOnce(shows([location(9012001), location(9012777)]))
      .mockResolvedValueOnce(null);

    const { conn, store } = fakeConn({ campaigns: [campaign(), lawnPaused] });
    const out = await routeFill.recordRun({ now: NOW, conn });

    expect(out.problems).toEqual(['Waves Fill - Lawn (route): Google did not answer the location read']);
    expect(out.campaigns[0].push).toMatchObject({ attempted: true, ok: true, budget: { changed: true, mode: 'base', amount: 50 } });
    expect(out.campaigns[1].push_skipped).toBe('campaign_not_active');
    expect(saved(store, routeFill.LAST_PUSH_DATE_KEY)).toEqual({ 'c-pest': '2026-11-23' });
  });

  test('stop mode already below 1% floor ($0.25 <= $0.50) is no_change with zero Google writes', async () => {
    mockBuild.mockReturnValue(record({ pest: [] }));
    mockGoogle.readCampaignGeoTargets.mockResolvedValue(shows([location(9012001)]));
    const { conn } = fakeConn({
      campaigns: [campaign({ budget_mode: 'stop', daily_budget_base: 50, daily_budget_current: 0.25 })],
    });
    const out = await routeFill.recordRun({ now: NOW, conn });

    expect(out.campaigns[0].push_skipped).toBe('no_change');
    expect(mockBudgetManager.setMode).not.toHaveBeenCalled();
  });

  test('post-mutation geo read-back failure stamps cooldown without raising budget', async () => {
    mockGoogle.syncCampaignZipTargets.mockResolvedValueOnce({
      ok: false,
      mutated: true,
      readbackFailed: true,
      added: 1,
      removed: 1,
    });
    const { conn, store } = fakeConn();
    const out = await routeFill.recordRun({ now: NOW, conn });

    expect(mockBudgetManager.setMode).not.toHaveBeenCalled();
    expect(out.campaigns[0].push).toEqual({
      attempted: true,
      ok: false,
      step: 'geo_targets',
      error: 'Google Ads location read-back failed',
    });
    expect(saved(store, routeFill.LAST_PUSH_DATE_KEY)).toEqual({ 'c-pest': '2026-11-23' });
  });

  test('schedule-error monthly-cap fallback skips non-Search campaigns and fails closed if Google Search check returns null', async () => {
    mockLoadInput.mockRejectedValueOnce(new Error('schedule query down'));
    const pmaxCampaign = campaign({
      id: 'c-pmax',
      campaign_name: 'Waves Fill - PMax (route)',
      platform_campaign_id: '99999',
    });
    const searchCampaign = campaign({
      id: 'c-pest',
      campaign_name: 'Waves Fill - Pest (route)',
      platform_campaign_id: '24535212382',
    });
    const unverifiedCampaign = campaign({
      id: 'c-unverified',
      campaign_name: 'Waves Fill - Lawn (route)',
      platform_campaign_id: '24535212391',
    });
    mockGoogle.readCampaignGeoTargets
      .mockResolvedValueOnce(shows([], { search: false }))
      .mockResolvedValueOnce(shows([], { search: true }))
      .mockResolvedValueOnce(null);

    const { conn, store } = fakeConn({
      campaigns: [pmaxCampaign, searchCampaign, unverifiedCampaign],
      monthlySpendRows: [{ cost: '4600.00' }],
    });
    await expect(routeFill.recordRun({ now: NOW, conn })).rejects.toThrow('schedule query down');

    expect(mockBudgetManager.pauseCampaignEmergency).toHaveBeenCalledTimes(1);
    expect(mockBudgetManager.pauseCampaignEmergency).toHaveBeenCalledWith(
      'c-pest',
      expect.stringContaining('Monthly cap guard'),
      { trigger: 'auto' },
    );
    expect(saved(store, routeFill.LAST_KEY)).toMatchObject({ error: 'schedule query down' });
    expect(mockRaiseAdminAlert).toHaveBeenCalledWith(
      'lead',
      expect.objectContaining({
        action: 'Monthly ad spend cap reached',
        why: expect.stringContaining('auto-pause failed'),
      }),
      expect.objectContaining({
        dedupeKey: 'ads-portfolio:monthly-cap:2026-11',
        refreshOnDedupe: true,
        bumpOnRefresh: true,
      }),
    );
  });
});
