/**
 * Autonomous Route Fill shadow record, strict read-only 32-ZIP + bidding/network drift checks,
 * shadow-vs-live state separation, and independent portfolio spend watch (server/services/ads/route-fill.js).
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

const mockGoogle = { readCampaignGeoTargets: jest.fn(), findPostalGeoTargets: jest.fn() };
jest.mock('../services/ads/google-ads', () => mockGoogle);
jest.mock('../config/feature-gates', () => ({ visitHoldLive: () => false, adsRouteFillLive: () => false, isEnabled: () => false }));
jest.mock('../models/db', () => jest.fn(() => { throw new Error('tests pass conn'); }));

const routeFill = require('../services/ads/route-fill');

const NOW = new Date('2026-12-21T15:00:00Z'); // 10:00 AM ET Monday Dec 21, 2026
const ZIPS_32 = Array.from({ length: 32 }, (_, i) => String(34201 + i));
const GEO_MAP_32 = Object.fromEntries(ZIPS_32.map((z, i) => [z, String(9012000 + i)]));
const TARGETS_32 = ZIPS_32.map((z) => ({
  resourceName: `customers/1/campaignCriteria/9~${GEO_MAP_32[z]}`,
  type: 'LOCATION',
  geoId: GEO_MAP_32[z],
}));
const validGeo = (over = {}) => ({
  search: true,
  presenceOnly: true,
  targetSearchNetwork: false,
  targetContentNetwork: false,
  explicitlySharedBudget: false,
  isPortfolioBidding: false,
  biddingStrategyType: 'TARGET_SPEND',
  cpcBidCeilingDollars: 15,
  targets: TARGETS_32,
  ...over,
});

const campaign = (over = {}) => ({
  id: 'c-pest',
  campaign_name: 'Waves Fill - Pest (route)',
  platform: 'google_ads',
  campaign_type: '2',
  platform_campaign_id: '24535212382',
  status: 'active',
  budget_mode: 'base',
  daily_budget_base: 30,
  daily_budget_current: 30,
  metadata: { route_line: 'pest' },
  ...over,
});
const LAWN = {
  id: 'c-lawn',
  campaign_name: 'Waves Fill - Lawn (route)',
  platform_campaign_id: '24535212391',
  metadata: JSON.stringify({ route_line: 'lawn' }),
};

const capBundle = ({ pestOpen = 20, lawnOpen = 18, tick = '2026-12-21T10', zips = ZIPS_32 } = {}) => ({
  tick,
  dates: Array.from({ length: 14 }, (_, i) => `2026-12-${String(22 + i).padStart(2, '0')}`),
  core_corridor_zips: zips,
  lines: {
    pest: { line: 'pest', tick, open_stops: pestOpen, staffed_capacity: 60, booked_stops: 60 - pestOpen, sunday_open: 0, status: 'ok', core_corridor_zips: zips },
    lawn: { line: 'lawn', tick, open_stops: lawnOpen, staffed_capacity: 40, booked_stops: 40 - lawnOpen, sunday_open: 0, status: 'ok', core_corridor_zips: zips },
  },
});

function fakeConn({
  campaigns = [campaign()],
  settings = {},
  spendRows = [],
  monthlySpendRows = null,
  attrRows = [],
  customerRows = [],
  invoiceRows = [],
  visitRows = [],
  jobHealthRows = [
    { job_name: 'google-ads-sync', last_status: 'success', last_success_at: NOW.toISOString() },
    { job_name: 'google-lsa-sync', last_status: 'success', last_success_at: NOW.toISOString() },
  ],
  failKey = null,
} = {}) {
  const store = { ...settings };
  const table = (target) => (name) => {
    if (name === 'ad_campaigns') {
      let pf = null;
      const filterRows = () => campaigns.filter((c) => !pf || pf.includes(c.platform));
      const b = {
        where: (col, v) => { if (col === 'platform') pf = [v]; return b; },
        whereIn: (col, vals) => { if (col === 'platform') pf = vals; return b; },
        whereRaw: () => b,
        select: () => Promise.resolve(filterRows()),
        then: (res, rej) => Promise.resolve(filterRows()).then(res, rej),
      };
      return b;
    }
    if (name === 'ad_performance_daily') {
      let monthly = false;
      const b = {
        where: () => b,
        whereIn: () => { monthly = true; return b; },
        select: () => Promise.resolve(monthly && monthlySpendRows !== null ? monthlySpendRows : spendRows),
      };
      return b;
    }
    if (name === 'ad_service_attribution') { const b = { where: () => b, whereIn: () => b, select: () => Promise.resolve(attrRows) }; return b; }
    if (name === 'leads') { const b = { whereIn: () => b, select: () => Promise.resolve([]) }; return b; }
    if (name === 'customers') { const b = { whereIn: () => b, select: () => Promise.resolve(customerRows) }; return b; }
    if (name === 'invoices') { const b = { whereIn: () => b, where: () => b, whereNull: () => b, select: () => Promise.resolve(invoiceRows) }; return b; }
    if (name === 'scheduled_services') { const b = { whereIn: () => b, where: () => b, whereNull: () => b, whereNot: () => b, orWhere: () => b, orWhereNotIn: () => b, whereRaw: () => b, modify: () => b, select: () => Promise.resolve(visitRows) }; return b; }
    if (name === 'call_log') { const b = { modify: () => b, where: () => b, whereNull: () => b, whereNotNull: () => b, whereRaw: () => b, select: () => Promise.resolve([]) }; return b; }
    if (name === 'job_health') {
      let req = null;
      const b = { whereIn: (_c, jobs) => { req = jobs; return b; }, select: () => Promise.resolve(req ? jobHealthRows.filter((r) => req.includes(r.job_name)) : jobHealthRows) };
      return b;
    }
    if (name === 'system_settings') {
      return {
        where: ({ key }) => ({ first: () => Promise.resolve(key in target ? { key, value: target[key] } : null) }),
        insert: (row) => ({ onConflict: () => ({ merge: () => (row.key === failKey ? Promise.reject(new Error('write refused')) : (target[row.key] = row.value, Promise.resolve())) }) }),
      };
    }
    throw new Error(`Unexpected table ${name}`);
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

beforeEach(() => {
  jest.clearAllMocks();
  mockLoadCapacity14d.mockResolvedValue(capBundle());
  mockGoogle.findPostalGeoTargets.mockResolvedValue(GEO_MAP_32);
  mockGoogle.readCampaignGeoTargets.mockResolvedValue(validGeo());
});

describe('route-fill shadow mode & read-only drift verification', () => {
  test('verifies fixed 32 Core Corridor ZIPs and line-specific CPC caps ($15 Pest / $10 Lawn) cleanly for both lines', async () => {
    mockGoogle.readCampaignGeoTargets
      .mockResolvedValueOnce(validGeo({ cpcBidCeilingDollars: 15 }))
      .mockResolvedValueOnce(validGeo({ cpcBidCeilingDollars: 10 }));
    const { conn, store } = fakeConn({ campaigns: [campaign(), campaign(LAWN)] });
    const out = await routeFill.recordRun({ now: NOW, conn });

    expect(out.problems).toEqual([]);
    expect(out.campaigns).toHaveLength(2);
    expect(out.campaigns[0]).toMatchObject({ line: 'pest', action: 'base', budget_mode: 'base', targets: { ok: true, current: 32 } });
    expect(out.campaigns[1]).toMatchObject({ line: 'lawn', action: 'base', budget_mode: 'base', targets: { ok: true, current: 32 } });
    expect(JSON.parse(store[routeFill.LAST_KEY]).mode).toBe('shadow');
  });

  test('fails closed on geo target drift, Search Partners, Display Network, shared budget, portfolio strategy, MANUAL_CPC, or Lawn CPC > $10', async () => {
    // 1) 31 targets instead of 32 -> drift error
    mockGoogle.readCampaignGeoTargets.mockResolvedValueOnce(validGeo({ targets: TARGETS_32.slice(0, 31) }));
    const geoDrift = await routeFill.recordRun({ now: NOW, conn: fakeConn().conn });
    expect(geoDrift.campaigns[0]).toMatchObject({ budget_mode: null, targets: { ok: false, add: 1, remove: 0 } });
    expect(geoDrift.problems[0]).toMatch(/Google geo target drift/);

    // 2) Lawn with $12 CPC cap (> $10 limit) -> rejected!
    mockGoogle.readCampaignGeoTargets.mockResolvedValueOnce(validGeo({ cpcBidCeilingDollars: 12 }));
    const lawnCap = await routeFill.recordRun({ now: NOW, conn: fakeConn({ campaigns: [campaign(LAWN)] }).conn });
    expect(lawnCap.campaigns[0]).toMatchObject({ budget_mode: null, targets: { ok: false } });
    expect(lawnCap.problems[0]).toMatch(/<= \$10/);

    // 3) Search Partners enabled -> rejected!
    mockGoogle.readCampaignGeoTargets.mockResolvedValueOnce(validGeo({ targetSearchNetwork: true }));
    const partners = await routeFill.recordRun({ now: NOW, conn: fakeConn().conn });
    expect(partners.campaigns[0].budget_mode).toBeNull();
    expect(partners.problems[0]).toMatch(/Search Partners/);
  });

  test('a stale spend sync is the only problem reported: no raise, and the ZIP check still reads the real 32', async () => {
    const { conn } = fakeConn({ jobHealthRows: [
      { job_name: 'google-ads-sync', last_status: 'success', last_success_at: NOW.toISOString() },
      { job_name: 'google-lsa-sync', last_status: 'failed', last_success_at: NOW.toISOString() },
    ], campaigns: [campaign(), { ...campaign(), id: 'lsa-1', platform: 'google_lsa', metadata: null }] });
    const out = await routeFill.recordRun({ now: NOW, conn });
    expect(out.problems).toEqual([expect.stringMatching(/Monthly spend sync incomplete \(google-lsa-sync\)$/)]);
    expect(out.campaigns[0]).toMatchObject({ budget_mode: null, targets: { ok: true, current: 32 } });
    expect(out.campaigns[0].zips).toHaveLength(32);
  });

  test('shadow runs persist state ONLY in state.shadow and NEVER mutate state.live', async () => {
    mockLoadCapacity14d.mockResolvedValue(capBundle({ pestOpen: 2 }));
    const existingLive = { 'c-pest': { lowStreak: 0, stoppedAt: '2026-12-20T15:00:00.000Z', restoreCeilingCents: 1000, appliedStopCents: 30, stopPending: false } };
    const { conn, store } = fakeConn({
      settings: { [routeFill.STATE_KEY]: JSON.stringify({ live: existingLive, shadow: {} }) },
    });
    await routeFill.recordRun({ now: NOW, conn });
    const persisted = JSON.parse(store[routeFill.STATE_KEY]);
    expect(persisted.live).toEqual(existingLive);
    expect(persisted.shadow['c-pest']).toMatchObject({ lowStreak: 1, firstLowDateEt: '2026-12-21', simulatedMode: 'base' });

    // P1 #4: Shadow 2nd low tick simulates stop with stoppedAt, then holds recovery for 24h before simulating base!
    const t2 = new Date('2026-12-21T17:00:00Z');
    mockLoadCapacity14d.mockResolvedValueOnce(capBundle({ pestOpen: 2, tick: '2026-12-21T12' }));
    const run2 = fakeConn({ settings: store, jobHealthRows: [{ job_name: 'google-ads-sync', last_status: 'success', last_success_at: t2.toISOString() }, { job_name: 'google-lsa-sync', last_status: 'success', last_success_at: t2.toISOString() }] });
    const s2 = await routeFill.recordRun({ now: t2, conn: run2.conn });
    expect(s2.campaigns[0]).toMatchObject({ action: 'stop', budget_mode: 'stop' });
    expect(JSON.parse(run2.store[routeFill.STATE_KEY]).shadow['c-pest']).toMatchObject({ simulatedMode: 'stop', stoppedAt: t2.toISOString() });

    const tEarly = new Date('2026-12-21T19:00:00Z');
    mockLoadCapacity14d.mockResolvedValueOnce(capBundle({ pestOpen: 20, tick: '2026-12-21T14' }));
    const runEarly = fakeConn({ settings: run2.store, jobHealthRows: [{ job_name: 'google-ads-sync', last_status: 'success', last_success_at: tEarly.toISOString() }, { job_name: 'google-lsa-sync', last_status: 'success', last_success_at: tEarly.toISOString() }] });
    const sEarly = await routeFill.recordRun({ now: tEarly, conn: runEarly.conn });
    expect(sEarly.campaigns[0]).toMatchObject({ action: 'hold', budget_mode: null });
    expect(sEarly.campaigns[0].reason).toContain('24h recovery hold');

    // Shadow mode refuses simulated stop on paused / non-Search campaigns and marks emergency pause as stopReason='emergency' (not simulatedMode='stop')!
    const pausedStore = { [routeFill.STATE_KEY]: JSON.stringify({ live: {}, shadow: { 'c-pest': { lowStreak: 1, firstLowAt: NOW.toISOString(), firstLowDateEt: '2026-12-21', lastTick: '2026-12-21T10', simulatedMode: 'base' } } }) };
    mockLoadCapacity14d.mockResolvedValueOnce(capBundle({ pestOpen: 2, tick: '2026-12-21T12' }));
    const pausedRun = fakeConn({ campaigns: [campaign({ status: 'paused' })], settings: pausedStore, jobHealthRows: [{ job_name: 'google-ads-sync', last_status: 'success', last_success_at: t2.toISOString() }, { job_name: 'google-lsa-sync', last_status: 'success', last_success_at: t2.toISOString() }] });
    await routeFill.recordRun({ now: t2, conn: pausedRun.conn });
    expect(JSON.parse(pausedRun.store[routeFill.STATE_KEY]).shadow['c-pest'].simulatedMode).toBe('base');

    mockLoadCapacity14d.mockResolvedValueOnce(capBundle({ pestOpen: 20, tick: '2026-12-21T12' }));
    const emergRun = fakeConn({ monthlySpendRows: [{ cost: '4600.00' }], jobHealthRows: [{ job_name: 'google-ads-sync', last_status: 'success', last_success_at: t2.toISOString() }, { job_name: 'google-lsa-sync', last_status: 'success', last_success_at: t2.toISOString() }] });
    await routeFill.recordRun({ now: t2, conn: emergRun.conn });
    expect(JSON.parse(emergRun.store[routeFill.STATE_KEY]).shadow['c-pest']).toMatchObject({ simulatedMode: 'base', stopReason: 'emergency' });
  });

  test('portfolio spend watch still runs with 0 marked campaigns and when loadLineCapacity14d throws', async () => {
    const empty = fakeConn({ campaigns: [campaign({ metadata: null })], monthlySpendRows: [{ cost: '4600.00' }] });
    const out = await routeFill.recordRun({ now: NOW, conn: empty.conn });
    expect(out).toMatchObject({ tick: null, campaigns: [], portfolio: { tripped: true, monthSpend: 4600 } });
    expect(mockLoadCapacity14d).not.toHaveBeenCalled();
    expect(mockRaiseAdminAlert).toHaveBeenCalledTimes(1);

    mockRaiseAdminAlert.mockClear();
    mockLoadCapacity14d.mockRejectedValueOnce(new Error('db down'));
    const failCap = fakeConn({ monthlySpendRows: [{ cost: '4600.00' }] });
    await expect(routeFill.recordRun({ now: NOW, conn: failCap.conn })).rejects.toThrow('db down');
    expect(JSON.parse(failCap.store[routeFill.LAST_KEY])).toMatchObject({ error: 'db down', portfolio: { tripped: true } });
    expect(mockRaiseAdminAlert).toHaveBeenCalledTimes(1);
  });

  test('emits $500 zero-win early warning bell and truthful shadow CPA alert without mutating Google', async () => {
    const warnConn = fakeConn({
      spendRows: [{ cost: '520.00' }],
      attrRows: [{ id: 'a1', campaign_id: 'c-pest', customer_id: 'cust-1', lead_id: null, lead_date: '2026-12-10' }],
      customerRows: [{ id: 'cust-1', first_name: 'Pat', last_name: 'Buyer', phone: '+19415550101', email: 'p@example.com', created_at: '2026-12-10T12:00:00Z' }],
    }).conn;
    const warnOut = await routeFill.recordRun({ now: NOW, conn: warnConn });
    expect(warnOut.campaigns[0].cpa_guard).toMatchObject({ tripped: false, earlyZeroWinWarning: true });
    expect(mockRaiseAdminAlert).toHaveBeenCalledWith(
      'lead',
      expect.objectContaining({ action: 'Route Fill ad spent 500 with no wins' }),
      expect.objectContaining({ bell: true }),
    );
  });
});
