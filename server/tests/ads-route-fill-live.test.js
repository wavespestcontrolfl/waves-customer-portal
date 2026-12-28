/**
 * Live autonomous Route Fill push tests (GATE_ADS_ROUTE_FILL_LIVE + GATE_ADS_BUDGET_LIVE_PUSH):
 * zero live geo mutations ever, 2-tick daytime confirmation, 24h recovery with restoreCeilingCents,
 * intervening manual-edit protection (live_budget_mismatch), stopPending raise lock,
 * and verified emergency pause overriding holds/night/config drift.
 */
jest.mock('../services/logger', () => ({ error: jest.fn(), warn: jest.fn(), info: jest.fn() }));
const mockRaiseAdminAlert = jest.fn(async () => ({ id: 'alert-1' }));
jest.mock('../services/admin-alert-compose', () => ({ raiseAdminAlert: mockRaiseAdminAlert }));

const mockLoadCapacity14d = jest.fn();
jest.mock('../services/ads/route-areas', () => ({
  LINES: { pest: 'general', lawn: 'lawn' },
  CORE_CORRIDOR_AREAS: ['bradenton_west', 'north_river', 'ranch', 'sarasota', 'university'],
  loadLineCapacity14d: mockLoadCapacity14d,
}));

const mockGoogle = {
  readCampaignGeoTargets: jest.fn(),
  findPostalGeoTargets: jest.fn(),
  syncCampaignZipTargets: jest.fn(),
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
    return typeof hold.until === 'string' && hold.until >= todayEt ? hold : null;
  }),
};
jest.mock('../services/ads/budget-manager', () => mockBudgetManager);

const mockFeatureGates = { adsRouteFillLive: jest.fn(), isEnabled: jest.fn(), visitHoldLive: () => false };
jest.mock('../config/feature-gates', () => mockFeatureGates);
jest.mock('../models/db', () => jest.fn(() => { throw new Error('tests pass conn'); }));

const routeFill = require('../services/ads/route-fill');

const TICK1 = new Date('2026-12-21T15:00:00Z'); // Mon 10:00 AM ET
const TICK2 = new Date('2026-12-21T17:00:00Z'); // Mon 12:00 PM ET (+2h)
const NEXT_DAY_24H = new Date('2026-12-22T17:00:00Z'); // Tue 12:00 PM ET (+24h)
const NIGHT_ET = new Date('2026-12-22T07:00:00Z'); // Tue 2:00 AM ET

const ZIPS_32 = Array.from({ length: 32 }, (_, i) => String(34201 + i));
const GEO_MAP_32 = Object.fromEntries(ZIPS_32.map((z, i) => [z, String(9012000 + i)]));
const TARGETS_32 = ZIPS_32.map((z) => ({ resourceName: `customers/1/campaignCriteria/9~${GEO_MAP_32[z]}`, type: 'LOCATION', geoId: GEO_MAP_32[z] }));
const validGeo = (over = {}) => ({
  search: true, presenceOnly: true, targetSearchNetwork: false, targetContentNetwork: false,
  explicitlySharedBudget: false, isPortfolioBidding: false, biddingStrategyType: 'TARGET_SPEND',
  cpcBidCeilingDollars: 15, targets: TARGETS_32, ...over,
});
const capBundle = (open, tick = '2026-12-21T10') => ({
  tick,
  dates: Array.from({ length: 14 }, (_, i) => `2026-12-${String(22 + i).padStart(2, '0')}`),
  core_corridor_zips: ZIPS_32,
  lines: {
    pest: { line: 'pest', tick, open_stops: open, staffed_capacity: 60, booked_stops: 60 - open, sunday_open: 0, status: 'ok', core_corridor_zips: ZIPS_32 },
  },
});
const campaign = (over = {}) => ({
  id: 'c-pest', campaign_name: 'Waves Fill - Pest (route)', platform: 'google_ads', campaign_type: '2',
  platform_campaign_id: '24535212382', status: 'active', budget_mode: 'base',
  daily_budget_base: 30, daily_budget_current: 30, metadata: { route_line: 'pest' }, ...over,
});

function fakeConn({
  campaigns = [campaign()],
  settings = {},
  spendRows = [],
  monthlySpendRows = null,
  jobHealthRows = null,
  nowForSync = TICK1,
} = {}) {
  const store = { ...settings };
  const jobs = jobHealthRows || [
    { job_name: 'google-ads-sync', last_status: 'success', last_success_at: nowForSync.toISOString() },
    { job_name: 'google-lsa-sync', last_status: 'success', last_success_at: nowForSync.toISOString() },
  ];
  const table = (target) => (name) => {
    if (name === 'ad_campaigns') {
      let pf = null;
      const list = () => campaigns.filter((c) => !pf || pf.includes(c.platform));
      const b = { where: (c, v) => { if (c === 'platform') pf = [v]; return b; }, whereIn: (c, vs) => { if (c === 'platform') pf = vs; return b; }, whereRaw: () => b, select: () => Promise.resolve(list()), then: (r, j) => Promise.resolve(list()).then(r, j) };
      return b;
    }
    if (name === 'ad_performance_daily') {
      let m = false;
      const b = { where: () => b, whereIn: () => { m = true; return b; }, select: () => Promise.resolve(m && monthlySpendRows !== null ? monthlySpendRows : spendRows) };
      return b;
    }
    if (name === 'ad_service_attribution') { const b = { where: () => b, whereIn: () => b, select: () => Promise.resolve([]) }; return b; }
    if (name === 'leads' || name === 'customers' || name === 'invoices' || name === 'scheduled_services' || name === 'call_log') {
      const b = { where: () => b, whereIn: () => b, whereNull: () => b, whereNotNull: () => b, whereNot: () => b, orWhere: () => b, orWhereNotIn: () => b, whereRaw: () => b, modify: () => b, select: () => Promise.resolve([]) };
      return b;
    }
    if (name === 'job_health') {
      let req = null;
      const b = { whereIn: (_c, js) => { req = js; return b; }, select: () => Promise.resolve(req ? jobs.filter((r) => req.includes(r.job_name)) : jobs) };
      return b;
    }
    if (name === 'system_settings') {
      return {
        where: ({ key }) => ({ first: () => Promise.resolve(key in target ? { key, value: target[key] } : null) }),
        insert: (row) => ({ onConflict: () => ({ merge: () => { target[row.key] = row.value; return Promise.resolve(); } }) }),
      };
    }
    throw new Error(`Unexpected table ${name}`);
  };
  const conn = table(store);
  conn.transaction = async (fn) => { const draft = { ...store }; const out = await fn(table(draft)); Object.assign(store, draft); return out; };
  return { conn, store };
}

beforeEach(() => {
  jest.clearAllMocks();
  mockFeatureGates.adsRouteFillLive.mockReturnValue(true);
  mockFeatureGates.isEnabled.mockImplementation((k) => k === 'adsBudgetLivePush');
  mockGoogle.findPostalGeoTargets.mockResolvedValue(GEO_MAP_32);
  mockGoogle.readCampaignGeoTargets.mockResolvedValue(validGeo());
  mockBudgetManager.setMode.mockResolvedValue({ newBudget: 0.3, previousDailyBudget: 10, googleAdsUpdated: true });
  mockBudgetManager.pauseCampaignEmergency.mockResolvedValue({ status: 'paused', googleAdsUpdated: true, verified: true, noop: false });
});

describe('live autonomous 2-tick throttle, restoreCeilingCents recovery, and safety locks', () => {
  test('never calls syncCampaignZipTargets, requires 2 daytime ticks to throttle, preserves $10 manual cut across $30->$10->$0.30, and recovers to $10 after 24h', async () => {
    // Tick 1 (10 AM ET, 3 open stops): holds, records streak=1, zero Google writes
    mockLoadCapacity14d.mockResolvedValueOnce(capBundle(3, '2026-12-21T10'));
    const run1 = fakeConn({ campaigns: [campaign({ daily_budget_base: 30, daily_budget_current: 10 })] });
    const out1 = await routeFill.recordRun({ now: TICK1, conn: run1.conn });
    expect(out1.campaigns[0].push_skipped).toBe('hold');
    expect(mockBudgetManager.setMode).not.toHaveBeenCalled();
    expect(mockGoogle.syncCampaignZipTargets).not.toHaveBeenCalled();

    // Tick 2 (12 PM ET, 3 open stops): confirmed stop! Pushes preventRaise stop and saves restoreCeilingCents=1000 ($10) + appliedStopCents=30 ($0.30)
    mockLoadCapacity14d.mockResolvedValueOnce(capBundle(3, '2026-12-21T12'));
    const run2 = fakeConn({ campaigns: [campaign({ daily_budget_base: 30, daily_budget_current: 10 })], settings: run1.store, nowForSync: TICK2 });
    const out2 = await routeFill.recordRun({ now: TICK2, conn: run2.conn });
    expect(out2.campaigns[0].push).toMatchObject({ attempted: true, ok: true, budget: { mode: 'stop', amount: 0.3 } });
    expect(mockBudgetManager.setMode).toHaveBeenCalledWith(
      'c-pest', 'stop', expect.stringContaining('2nd daytime tick'),
      expect.objectContaining({ preventRaise: true, verifyReadback: true }),
    );
    const savedState = JSON.parse(run2.store[routeFill.STATE_KEY]).live['c-pest'];
    expect(savedState).toMatchObject({ stoppedAt: TICK2.toISOString(), restoreCeilingCents: 1000, appliedStopCents: 30, stopPending: false });

    // 24h later (Tue 12 PM ET, 15 open stops): recovers capped at restoreCeilingDollars=$10 and checks expectedLiveBudgetDollars=$0.30!
    mockBudgetManager.setMode.mockResolvedValueOnce({ newBudget: 10, previousDailyBudget: 0.3, googleAdsUpdated: true, livePushAttempted: true });
    mockLoadCapacity14d.mockResolvedValueOnce(capBundle(15, '2026-12-22T12'));
    const run3 = fakeConn({
      campaigns: [campaign({
        budget_mode: 'stop', daily_budget_base: 30, daily_budget_current: 0.3,
        metadata: { route_line: 'pest', route_fill_stop: { stoppedAt: TICK2.toISOString(), restoreCeilingCents: 1000, appliedStopCents: 30 } },
      })],
      settings: run2.store,
      nowForSync: NEXT_DAY_24H,
    });
    const out3 = await routeFill.recordRun({ now: NEXT_DAY_24H, conn: run3.conn });
    expect(out3.campaigns[0].push).toMatchObject({ attempted: true, ok: true, budget: { mode: 'base', amount: 10 } });
    expect(mockBudgetManager.setMode).toHaveBeenCalledWith(
      'c-pest', 'base', expect.stringContaining('restoring base'),
      expect.objectContaining({ restoreCeilingDollars: 10, expectedLiveBudgetDollars: 0.3, verifyReadback: true, routeFillStopAnchor: true }),
    );
    expect(mockGoogle.syncCampaignZipTargets).not.toHaveBeenCalled();

    // P0 #1: 2 hours AFTER recovery ($10 in base mode while daily_budget_base is $30) -> MUST stay no_change (NEVER raise $10 -> $30)!
    mockBudgetManager.setMode.mockClear();
    const afterRec = new Date('2026-12-22T19:00:00Z');
    mockLoadCapacity14d.mockResolvedValueOnce(capBundle(20, '2026-12-22T14'));
    const run4 = fakeConn({
      campaigns: [campaign({ budget_mode: 'base', daily_budget_base: 30, daily_budget_current: 10 })],
      settings: run3.store,
      nowForSync: afterRec,
    });
    const out4 = await routeFill.recordRun({ now: afterRec, conn: run4.conn });
    expect(out4.campaigns[0].push_skipped).toBe('no_change');
    expect(mockBudgetManager.setMode).not.toHaveBeenCalled();
  });

  test('a stopped campaign with room is not raised back to base while a spend sync is stale, though its ZIPs match', async () => {
    mockLoadCapacity14d.mockResolvedValueOnce(capBundle(15, '2026-12-22T12'));
    const { conn } = fakeConn({
      campaigns: [
        campaign({
          budget_mode: 'stop', daily_budget_base: 30, daily_budget_current: 0.3,
          metadata: { route_line: 'pest', route_fill_stop: { stoppedAt: TICK2.toISOString(), restoreCeilingCents: 1000, appliedStopCents: 30 } },
        }),
        { ...campaign(), id: 'lsa-1', platform: 'google_lsa', metadata: null },
      ],
      jobHealthRows: [
        { job_name: 'google-ads-sync', last_status: 'success', last_success_at: NEXT_DAY_24H.toISOString() },
        { job_name: 'google-lsa-sync', last_status: 'failed', last_success_at: NEXT_DAY_24H.toISOString() },
      ],
    });
    const out = await routeFill.recordRun({ now: NEXT_DAY_24H, conn });
    expect(out.campaigns[0]).toMatchObject({ push_skipped: 'preflight_failed', targets: { ok: true } });
    expect(mockBudgetManager.setMode).not.toHaveBeenCalled();
  });

  test('skips recovery cleanly without overwriting when owner manually edited Google budget (live_budget_mismatch)', async () => {
    mockLoadCapacity14d.mockResolvedValueOnce(capBundle(15, '2026-12-22T12'));
    mockBudgetManager.setMode.mockRejectedValueOnce(Object.assign(new Error('drifted'), { code: 'live_budget_mismatch', observedBudget: 5 }));
    const prior = { live: { 'c-pest': { stoppedAt: TICK2.toISOString(), restoreCeilingCents: 1000, appliedStopCents: 30, stopPending: false } }, shadow: {} };
    const { conn, store } = fakeConn({
      campaigns: [campaign({
        budget_mode: 'stop', daily_budget_base: 30, daily_budget_current: 0.3,
        metadata: { route_line: 'pest', route_fill_stop: { stoppedAt: TICK2.toISOString(), restoreCeilingCents: 1000, appliedStopCents: 30 } },
      })],
      settings: { [routeFill.STATE_KEY]: JSON.stringify(prior) },
      nowForSync: NEXT_DAY_24H,
    });
    const out = await routeFill.recordRun({ now: NEXT_DAY_24H, conn });
    expect(out.problems).toEqual([]);
    expect(out.campaigns[0].push_skipped).toBe('manual_budget_edit');
    // Must preserve appliedStopCents & restoreCeilingCents so a subsequent tick cannot overwrite the owner's manual edit
    expect(JSON.parse(store[routeFill.STATE_KEY]).live['c-pest']).toMatchObject({
      restoreCeilingCents: 1000,
      appliedStopCents: 30,
    });
  });

  test('persists stopPending=true AND original pre-stop ceiling on unverified stop failure, passes forceLiveVerify on retry, and refuses local-only noop', async () => {
    mockLoadCapacity14d.mockResolvedValueOnce(capBundle(2, '2026-12-21T12'));
    mockBudgetManager.setMode.mockRejectedValueOnce(Object.assign(new Error('readback failed'), {
      code: 'live_push_readback_failed', stopPending: true, previousDailyBudget: 10, attemptedBudget: 0.3,
    }));
    const prior = { live: { 'c-pest': { lowStreak: 1, firstLowAt: TICK1.toISOString(), firstLowDateEt: '2026-12-21', lastTick: '2026-12-21T10' } }, shadow: {} };
    const runFail = fakeConn({
      campaigns: [campaign({ daily_budget_base: 30, daily_budget_current: 10 })],
      settings: { [routeFill.STATE_KEY]: JSON.stringify(prior) },
      nowForSync: TICK2,
    });
    const outFail = await routeFill.recordRun({ now: TICK2, conn: runFail.conn });
    expect(outFail.campaigns[0].push).toMatchObject({ attempted: true, ok: false });
    expect(JSON.parse(runFail.store[routeFill.STATE_KEY]).live['c-pest']).toMatchObject({
      stopPending: true, restoreCeilingCents: 1000, appliedStopCents: 30, stoppedAt: TICK2.toISOString(),
    });

    // If retry returns livePushAttempted: false (local-only noop), stopPending MUST stay true!
    mockBudgetManager.setMode.mockResolvedValueOnce({ newBudget: 0.3, previousDailyBudget: 0.3, googleAdsUpdated: false, livePushAttempted: false, noop: true });
    mockLoadCapacity14d.mockResolvedValueOnce(capBundle(20, '2026-12-21T14'));
    const runLocalNoop = fakeConn({ campaigns: [campaign({ budget_mode: 'stop', daily_budget_base: 30, daily_budget_current: 0.3 })], settings: runFail.store, nowForSync: new Date('2026-12-21T19:00:00Z') });
    await routeFill.recordRun({ now: new Date('2026-12-21T19:00:00Z'), conn: runLocalNoop.conn });
    expect(JSON.parse(runLocalNoop.store[routeFill.STATE_KEY]).live['c-pest'].stopPending).toBe(true);

    // Next tick with livePushAttempted: true verifies live Google budget with forceLiveVerify: true AND preserves original $10 ceiling!
    mockBudgetManager.setMode.mockResolvedValueOnce({ newBudget: 0.3, previousDailyBudget: 0.3, googleAdsUpdated: false, livePushAttempted: true, noop: true });
    mockLoadCapacity14d.mockResolvedValueOnce(capBundle(20, '2026-12-22T12'));
    const runNext = fakeConn({ campaigns: [campaign({ budget_mode: 'stop', daily_budget_base: 30, daily_budget_current: 0.3 })], settings: runLocalNoop.store, nowForSync: NEXT_DAY_24H });
    const outNext = await routeFill.recordRun({ now: NEXT_DAY_24H, conn: runNext.conn });
    expect(outNext.campaigns[0]).toMatchObject({ action: 'stop', budget_mode: 'stop' });
    expect(mockBudgetManager.setMode).toHaveBeenLastCalledWith(
      'c-pest', 'stop', expect.any(String),
      expect.objectContaining({ forceLiveVerify: true, preventRaise: true, verifyReadback: true }),
    );
    expect(JSON.parse(runNext.store[routeFill.STATE_KEY]).live['c-pest']).toMatchObject({
      stopPending: false, restoreCeilingCents: 1000, appliedStopCents: 30,
    });
  });

  test('emergency monthly-cap pause overrides owner hold, runs at night, and runs even with config drift', async () => {
    mockLoadCapacity14d.mockResolvedValueOnce(capBundle(20, '2026-12-22T02'));
    mockGoogle.readCampaignGeoTargets.mockResolvedValueOnce(validGeo({ targetSearchNetwork: true }));
    const { conn } = fakeConn({
      campaigns: [campaign({ metadata: { route_line: 'pest', budget_hold: { mode: 'base', until: '2026-12-31' } } })],
      monthlySpendRows: [{ cost: '4600.00' }],
      nowForSync: NIGHT_ET,
    });
    const out = await routeFill.recordRun({ now: NIGHT_ET, conn });
    expect(out.campaigns[0].push).toMatchObject({ attempted: true, ok: true, action: 'pause', paused: true });
    expect(mockBudgetManager.pauseCampaignEmergency).toHaveBeenCalledTimes(1);
    expect(mockBudgetManager.setMode).not.toHaveBeenCalled();
  });

  test('healthy campaign emergency stop clears zips without false 32-ZIP error and refreshes CPA alert on pause outcome change', async () => {
    mockLoadCapacity14d.mockResolvedValueOnce(capBundle(20, '2026-12-22T12'));
    mockBudgetManager.pauseCampaignEmergency.mockRejectedValueOnce(new Error('google pause timeout'));
    const { conn } = fakeConn({
      campaigns: [campaign()],
      spendRows: [{ cost: '850.00' }],
      nowForSync: NEXT_DAY_24H,
    });
    const out = await routeFill.recordRun({ now: NEXT_DAY_24H, conn });
    expect(out.campaigns[0].targets.ok).toBe(true);
    expect(out.problems).toEqual([expect.stringContaining('live push failed (google pause timeout)')]);
    expect(mockRaiseAdminAlert).toHaveBeenCalledWith(
      'lead',
      expect.objectContaining({ action: 'Route Fill ad hit CPA guard', why: expect.stringContaining('auto-pause failed'), link: '/admin/ppc?tab=route-fill' }),
      expect.objectContaining({
        bell: true,
        dedupeKey: 'ads-spend:2026-12',
        refreshOnDedupe: true,
        bumpOnRefresh: true,
        metadata: expect.objectContaining({ itemKeys: ['cost:c-pest:pause_failed'] }),
      }),
    );
    const cpaOpts = mockRaiseAdminAlert.mock.calls.find((c) => c[2]?.dedupeKey?.startsWith('ads-spend:'))[2];
    expect(cpaOpts.ringOnRefresh({}, { 'shown:cost:c-pest:paused': true })).toBe(true);
    expect(cpaOpts.ringOnRefresh({}, { 'shown:cost:c-pest:pause_failed': true })).toBe(false);
  });

  test('schedule-error monthly-cap fallback skips non-Search campaigns and fails closed if Google Search check returns null', async () => {
    mockLoadCapacity14d.mockRejectedValueOnce(new Error('capacity read down'));
    const pmax = campaign({ id: 'c-pmax', campaign_name: 'Waves Fill - PMax', platform_campaign_id: '99999' });
    const search = campaign({ id: 'c-pest', campaign_name: 'Waves Fill - Pest', platform_campaign_id: '24535212382' });
    const unverified = campaign({ id: 'c-lawn', campaign_name: 'Waves Fill - Lawn', platform_campaign_id: '24535212391', metadata: { route_line: 'lawn' } });
    mockGoogle.readCampaignGeoTargets
      .mockResolvedValueOnce(validGeo({ search: false }))
      .mockResolvedValueOnce(validGeo({ search: true }))
      .mockResolvedValueOnce(null);

    const { conn } = fakeConn({
      campaigns: [pmax, search, unverified],
      monthlySpendRows: [{ cost: '4600.00' }],
      nowForSync: TICK1,
    });
    await expect(routeFill.recordRun({ now: TICK1, conn })).rejects.toThrow('capacity read down');
    expect(mockBudgetManager.pauseCampaignEmergency).toHaveBeenCalledTimes(1);
    expect(mockBudgetManager.pauseCampaignEmergency).toHaveBeenCalledWith(
      'c-pest',
      expect.stringContaining('Monthly cap guard'),
      { trigger: 'auto' },
    );
  });

  test('P0 #2: stopped campaign without state anchor holds fail-closed, and atomic campaign.metadata.route_fill_stop preserves 24h hold + ceiling if state save failed', async () => {
    // 1) Missing BOTH state and metadata.route_fill_stop -> holds fail-closed (NEVER raises $0.30 -> $30)!
    mockLoadCapacity14d.mockResolvedValueOnce(capBundle(20, '2026-12-22T12'));
    const noAnchor = fakeConn({ campaigns: [campaign({ budget_mode: 'stop', daily_budget_base: 30, daily_budget_current: 0.3 })], nowForSync: NEXT_DAY_24H });
    const held = await routeFill.recordRun({ now: NEXT_DAY_24H, conn: noAnchor.conn });
    expect(held.campaigns[0]).toMatchObject({ action: 'hold', budget_mode: null, push_skipped: 'hold' });
    expect(mockBudgetManager.setMode).not.toHaveBeenCalled();

    // 2) State save failed (STATE_KEY empty), but atomic metadata.route_fill_stop exists -> enforces 24h hold first, then caps recovery at $10!
    const twoHrsLater = new Date('2026-12-21T19:00:00Z');
    const stoppedCamp = campaign({
      budget_mode: 'stop', daily_budget_base: 30, daily_budget_current: 0.3,
      metadata: { route_line: 'pest', route_fill_stop: { stoppedAt: TICK2.toISOString(), restoreCeilingCents: 1000, appliedStopCents: 30 } },
    });
    mockLoadCapacity14d.mockResolvedValueOnce(capBundle(20, '2026-12-21T14'));
    const early = await routeFill.recordRun({ now: twoHrsLater, conn: fakeConn({ campaigns: [stoppedCamp], nowForSync: twoHrsLater }).conn });
    expect(early.campaigns[0]).toMatchObject({ action: 'hold', budget_mode: null });
    expect(mockBudgetManager.setMode).not.toHaveBeenCalled();

    mockBudgetManager.setMode.mockResolvedValueOnce({ newBudget: 10, previousDailyBudget: 0.3, googleAdsUpdated: true, livePushAttempted: true });
    mockLoadCapacity14d.mockResolvedValueOnce(capBundle(20, '2026-12-22T12'));
    const ready = await routeFill.recordRun({ now: NEXT_DAY_24H, conn: fakeConn({ campaigns: [stoppedCamp], nowForSync: NEXT_DAY_24H }).conn });
    expect(ready.campaigns[0].push).toMatchObject({ attempted: true, ok: true, budget: { mode: 'base', amount: 10 } });
    expect(mockBudgetManager.setMode).toHaveBeenCalledWith('c-pest', 'base', expect.any(String), expect.objectContaining({ restoreCeilingDollars: 10, expectedLiveBudgetDollars: 0.3 }));
  });

  test('P0 #3 & P1 #3: persistent config drift still allows 2-tick capacity stop, and shared ZIP lookup error never bypasses Search-only emergency pause guard', async () => {
    // Persistent Search Partners drift on BOTH ticks -> Tick 1 saves lowStreak=1, Tick 2 executes downward stop!
    mockGoogle.readCampaignGeoTargets.mockResolvedValue(validGeo({ targetSearchNetwork: true }));
    mockLoadCapacity14d.mockResolvedValueOnce(capBundle(3, '2026-12-21T10'));
    const drift1 = fakeConn({ nowForSync: TICK1 });
    const d1 = await routeFill.recordRun({ now: TICK1, conn: drift1.conn });
    expect(d1.campaigns[0].push_skipped).toBe('hold');
    expect(JSON.parse(drift1.store[routeFill.STATE_KEY]).live['c-pest'].lowStreak).toBe(1);

    mockLoadCapacity14d.mockResolvedValueOnce(capBundle(3, '2026-12-21T12'));
    const drift2 = fakeConn({ settings: drift1.store, nowForSync: TICK2 });
    const d2 = await routeFill.recordRun({ now: TICK2, conn: drift2.conn });
    expect(d2.campaigns[0].push).toMatchObject({ attempted: true, ok: true, budget: { mode: 'stop', amount: 0.3 } });

    // Shared ZIP lookup throws -> non-Search campaign STILL runs readCampaignGeoTargets and is NOT paused!
    mockBudgetManager.pauseCampaignEmergency.mockClear();
    mockGoogle.findPostalGeoTargets.mockRejectedValueOnce(new Error('geo lookup 503'));
    mockGoogle.readCampaignGeoTargets.mockResolvedValueOnce(validGeo({ search: false }));
    mockLoadCapacity14d.mockResolvedValueOnce(capBundle(20, '2026-12-21T12'));
    const nonSearch = await routeFill.recordRun({ now: TICK2, conn: fakeConn({ monthlySpendRows: [{ cost: '4600.00' }], nowForSync: TICK2 }).conn });
    expect(nonSearch.campaigns[0].targets.nonSearch).toBe(true);
    expect(nonSearch.campaigns[0].push_skipped).toBe('preflight_failed');
    expect(mockBudgetManager.pauseCampaignEmergency).not.toHaveBeenCalled();
  });

  test('P0-R2: null location read fails emergency pause loudly, manual base return clears stale stop anchors, pending retry preserves original stop floor, and healthy tick clears streak despite drift', async () => {
    // 1) Null Google location read on emergency stop MUST fail loudly (pauseSummary.failed=1 -> auto-pause failed alert)!
    mockGoogle.readCampaignGeoTargets.mockResolvedValueOnce(null);
    mockLoadCapacity14d.mockResolvedValueOnce(capBundle(20, '2026-12-21T12'));
    const nullGeo = await routeFill.recordRun({ now: TICK2, conn: fakeConn({ monthlySpendRows: [{ cost: '4600.00' }], nowForSync: TICK2 }).conn });
    expect(nullGeo.campaigns[0].push).toMatchObject({ attempted: true, ok: false });
    expect(mockRaiseAdminAlert).toHaveBeenCalledWith(
      'lead',
      expect.objectContaining({ action: 'Monthly ad spend cap reached', why: expect.stringContaining('auto-pause failed') }),
      expect.any(Object),
    );

    // 2) Manual return to base ($5) clears stale stop anchor ($30) so next stop anchors fresh $5 ceiling!
    mockBudgetManager.setMode.mockResolvedValueOnce({ newBudget: 0.3, previousDailyBudget: 5, googleAdsUpdated: true, livePushAttempted: true });
    mockLoadCapacity14d.mockResolvedValueOnce(capBundle(2, '2026-12-21T12'));
    const stalePrior = { live: { 'c-pest': { lowStreak: 1, firstLowAt: TICK1.toISOString(), firstLowDateEt: '2026-12-21', lastTick: '2026-12-21T10', stoppedAt: '2026-12-01T10:00:00.000Z', restoreCeilingCents: 3000, appliedStopCents: 30, stopPending: false } }, shadow: {} };
    const staleRun = fakeConn({ campaigns: [campaign({ budget_mode: 'base', daily_budget_base: 30, daily_budget_current: 5 })], settings: { [routeFill.STATE_KEY]: JSON.stringify(stalePrior) }, nowForSync: TICK2 });
    await routeFill.recordRun({ now: TICK2, conn: staleRun.conn });
    expect(JSON.parse(staleRun.store[routeFill.STATE_KEY]).live['c-pest']).toMatchObject({ stoppedAt: TICK2.toISOString(), restoreCeilingCents: 500, appliedStopCents: 30 });

    // 3) Pending-stop retry discovering manual $0.10 decrease keeps appliedStopCents=30 so recovery refuses to overwrite $0.10!
    mockBudgetManager.setMode.mockResolvedValueOnce({ newBudget: 0.1, previousDailyBudget: 0.1, googleAdsUpdated: false, livePushAttempted: true, noop: true });
    mockLoadCapacity14d.mockResolvedValueOnce(capBundle(20, '2026-12-21T12'));
    const pendingPrior = { live: { 'c-pest': { stopPending: true, stoppedAt: TICK1.toISOString(), restoreCeilingCents: 1000, appliedStopCents: 30 } }, shadow: {} };
    const pendingRun = fakeConn({ campaigns: [campaign({ budget_mode: 'stop', daily_budget_base: 30, daily_budget_current: 0.3 })], settings: { [routeFill.STATE_KEY]: JSON.stringify(pendingPrior) }, nowForSync: TICK2 });
    await routeFill.recordRun({ now: TICK2, conn: pendingRun.conn });
    expect(JSON.parse(pendingRun.store[routeFill.STATE_KEY]).live['c-pest']).toMatchObject({ stopPending: false, appliedStopCents: 30, restoreCeilingCents: 1000 });

    // 4) High-capacity tick (16 open stops) resets lowStreak=0 even when config drift fails preflight!
    mockGoogle.readCampaignGeoTargets.mockResolvedValueOnce(validGeo({ targetSearchNetwork: true }));
    mockLoadCapacity14d.mockResolvedValueOnce(capBundle(16, '2026-12-21T12'));
    const streakPrior = { live: { 'c-pest': { lowStreak: 1, firstLowAt: TICK1.toISOString(), firstLowDateEt: '2026-12-21', lastTick: '2026-12-21T10' } }, shadow: {} };
    const resetRun = fakeConn({ settings: { [routeFill.STATE_KEY]: JSON.stringify(streakPrior) }, nowForSync: TICK2 });
    const resetOut = await routeFill.recordRun({ now: TICK2, conn: resetRun.conn });
    expect(resetOut.campaigns[0].push_skipped).toBe('preflight_failed');
    expect(JSON.parse(resetRun.store[routeFill.STATE_KEY]).live['c-pest'].lowStreak).toBe(0);
  });

  test('P0-R3: atomic metadata.route_fill_stop overrides stale cached state, pending retry fresh cut lowers ceiling & restarts 24h hold, and each live kill-switch blocks writes independently', async () => {
    // 1) Stale STATE_KEY ($30, old stoppedAt) MUST lose to newer atomic campaign.metadata.route_fill_stop ($5, 2h ago -> holds 24h)!
    const twoHrsAgo = new Date('2026-12-21T15:00:00Z');
    const staleState = { live: { 'c-pest': { stoppedAt: '2026-12-10T10:00:00.000Z', restoreCeilingCents: 3000, appliedStopCents: 30, stopPending: false } }, shadow: {} };
    const campNewAnchor = campaign({
      budget_mode: 'stop', daily_budget_base: 30, daily_budget_current: 0.3,
      metadata: { route_line: 'pest', route_fill_stop: { stoppedAt: twoHrsAgo.toISOString(), restoreCeilingCents: 500, appliedStopCents: 30 } },
    });
    mockLoadCapacity14d.mockResolvedValueOnce(capBundle(20, '2026-12-21T12'));
    const heldNew = await routeFill.recordRun({ now: TICK2, conn: fakeConn({ campaigns: [campNewAnchor], settings: { [routeFill.STATE_KEY]: JSON.stringify(staleState) }, nowForSync: TICK2 }).conn });
    expect(heldNew.campaigns[0]).toMatchObject({ action: 'hold', budget_mode: null });
    expect(mockBudgetManager.setMode).not.toHaveBeenCalled();

    // 2) Pending-stop retry that performs a FRESH live cut ($5 -> $0.30, googleAdsUpdated: true) caps ceiling at $5 and restarts stoppedAt=now!
    mockBudgetManager.setMode.mockResolvedValueOnce({ newBudget: 0.3, previousDailyBudget: 5, googleAdsUpdated: true, livePushAttempted: true });
    mockLoadCapacity14d.mockResolvedValueOnce(capBundle(20, '2026-12-21T12'));
    const pendingBig = { live: { 'c-pest': { stopPending: true, stoppedAt: '2026-12-20T10:00:00.000Z', restoreCeilingCents: 3000, appliedStopCents: 30 } }, shadow: {} };
    const freshRetry = fakeConn({ settings: { [routeFill.STATE_KEY]: JSON.stringify(pendingBig) }, nowForSync: TICK2 });
    await routeFill.recordRun({ now: TICK2, conn: freshRetry.conn });
    expect(JSON.parse(freshRetry.store[routeFill.STATE_KEY]).live['c-pest']).toMatchObject({
      stopPending: false, stoppedAt: TICK2.toISOString(), restoreCeilingCents: 500, appliedStopCents: 30,
    });

    // 3) Independent kill switches: turning off EITHER GATE_ADS_ROUTE_FILL_LIVE OR GATE_ADS_BUDGET_LIVE_PUSH blocks both capacity stops & emergency pauses!
    const lowPrior = { live: { 'c-pest': { lowStreak: 1, firstLowAt: TICK1.toISOString(), firstLowDateEt: '2026-12-21', lastTick: '2026-12-21T10' } }, shadow: {} };
    for (const [rfLive, budgetLive] of [[false, true], [true, false]]) {
      mockBudgetManager.setMode.mockClear();
      mockBudgetManager.pauseCampaignEmergency.mockClear();
      mockFeatureGates.adsRouteFillLive.mockReturnValue(rfLive);
      mockFeatureGates.isEnabled.mockImplementation((k) => k === 'adsBudgetLivePush' && budgetLive);

      mockLoadCapacity14d.mockResolvedValueOnce(capBundle(2, '2026-12-21T12'));
      await routeFill.recordRun({ now: TICK2, conn: fakeConn({ settings: { [routeFill.STATE_KEY]: JSON.stringify(lowPrior) }, nowForSync: TICK2 }).conn });
      mockLoadCapacity14d.mockResolvedValueOnce(capBundle(20, '2026-12-21T12'));
      await routeFill.recordRun({ now: TICK2, conn: fakeConn({ monthlySpendRows: [{ cost: '4600.00' }], nowForSync: TICK2 }).conn });

      expect(mockBudgetManager.setMode).not.toHaveBeenCalled();
      expect(mockBudgetManager.pauseCampaignEmergency).not.toHaveBeenCalled();
    }
    mockFeatureGates.adsRouteFillLive.mockReturnValue(true);
    mockFeatureGates.isEnabled.mockImplementation((k) => k === 'adsBudgetLivePush');

    // 4) Stale STATE_KEY CANNOT override a manual stop (missing metadata.route_fill_stop)!
    mockLoadCapacity14d.mockResolvedValueOnce(capBundle(20, '2026-12-22T12'));
    const manualStop = await routeFill.recordRun({
      now: NEXT_DAY_24H,
      conn: fakeConn({
        campaigns: [campaign({ budget_mode: 'stop', daily_budget_base: 30, daily_budget_current: 0.3 })],
        settings: { [routeFill.STATE_KEY]: JSON.stringify(staleState) },
        nowForSync: NEXT_DAY_24H,
      }).conn,
    });
    expect(manualStop.campaigns[0]).toMatchObject({ action: 'hold', budget_mode: null });
    expect(mockBudgetManager.setMode).not.toHaveBeenCalled();

    // 5) Failed pending retry that made a fresh $5 -> $0.30 cut updates ceiling to $5 & restarts stoppedAt=now!
    mockBudgetManager.setMode.mockRejectedValueOnce(Object.assign(new Error('readback failed'), {
      code: 'live_push_readback_failed', stopPending: true, previousDailyBudget: 5, attemptedBudget: 0.3,
    }));
    mockLoadCapacity14d.mockResolvedValueOnce(capBundle(20, '2026-12-21T12'));
    const failedFresh = fakeConn({ settings: { [routeFill.STATE_KEY]: JSON.stringify(pendingBig) }, nowForSync: TICK2 });
    await routeFill.recordRun({ now: TICK2, conn: failedFresh.conn });
    expect(JSON.parse(failedFresh.store[routeFill.STATE_KEY]).live['c-pest']).toMatchObject({
      stopPending: true, stoppedAt: TICK2.toISOString(), restoreCeilingCents: 500, appliedStopCents: 30,
    });

    // 6) Standalone isSearchCampaign fallback allows BOTH emergency pause AND downward capacity stop when geo read returns null, and emergency override records action='stop'!
    mockGoogle.isSearchCampaign = jest.fn().mockResolvedValue(true);
    mockGoogle.readCampaignGeoTargets.mockResolvedValueOnce(null);
    mockLoadCapacity14d.mockResolvedValueOnce(capBundle(20, '2026-12-21T12'));
    const fallbackPause = await routeFill.recordRun({ now: TICK2, conn: fakeConn({ monthlySpendRows: [{ cost: '4600.00' }], nowForSync: TICK2 }).conn });
    expect(fallbackPause.campaigns[0]).toMatchObject({ action: 'stop', budget_mode: 'stop', push: { attempted: true, ok: true, action: 'pause', paused: true } });

    mockBudgetManager.setMode.mockResolvedValueOnce({ newBudget: 0.3, previousDailyBudget: 30, googleAdsUpdated: true, livePushAttempted: true });
    mockGoogle.readCampaignGeoTargets.mockResolvedValueOnce(null);
    mockLoadCapacity14d.mockResolvedValueOnce(capBundle(2, '2026-12-21T12'));
    const fallbackCapStop = await routeFill.recordRun({ now: TICK2, conn: fakeConn({ settings: { [routeFill.STATE_KEY]: JSON.stringify(lowPrior) }, nowForSync: TICK2 }).conn });
    expect(fallbackCapStop.campaigns[0].push).toMatchObject({ attempted: true, ok: true, budget: { mode: 'stop', amount: 0.3 } });
    delete mockGoogle.isSearchCampaign;
  });
});
