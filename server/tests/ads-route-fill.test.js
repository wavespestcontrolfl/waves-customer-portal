// Route fill record (services/ads/route-fill.js): the pure decision and list diff, recordRun(), and the cron's step
// recordRouteFill(). The record says
// what a route-following fill ad would do. What it must never do: change anything in Google (the Google mock below
// has the two READ functions only, so any write would throw), say "base" for a campaign that fails a check, or
// count a change that would empty a campaign's location list.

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

const mockGoogle = { readCampaignGeoTargets: jest.fn(), findPostalGeoTargets: jest.fn() };
jest.mock('../services/ads/google-ads', () => mockGoogle);
const mockVisitHoldLive = jest.fn(() => false);
jest.mock('../config/feature-gates', () => ({ visitHoldLive: () => mockVisitHoldLive() }));
jest.mock('../models/db', () => jest.fn(() => { throw new Error('the tests pass their own connection'); }));

const logger = require('../services/logger');
const routeFill = require('../services/ads/route-fill');

const NOW = new Date('2026-11-23T15:00:03Z'); // 10:00 AM ET, Monday Nov 23, 2026

const campaign = (over = {}) => ({
  id: 'c-pest',
  campaign_name: 'Waves Fill - Pest (route)',
  platform: 'google_ads',
  campaign_type: '2',
  platform_campaign_id: '24535212382',
  status: 'active',
  metadata: { route_line: 'pest' },
  ...over,
});
const LAWN = { id: 'c-lawn', campaign_name: 'Waves Fill - Lawn (route)', platform_campaign_id: '24535212391', metadata: JSON.stringify({ route_line: 'lawn' }) };

// A route-areas record with what the record reads: the tick, the two dates and each line's ZIPs and areas.
const record = ({ pest = ['34202', '34211'], lawn = [], tick = '2026-11-23T10' } = {}) => ({
  at: NOW.toISOString(),
  tick,
  dates: ['2026-11-23', '2026-11-24'],
  lines: {
    pest: { card_line: 'general', zips: pest, areas: pest.length ? ['ranch'] : [] },
    lawn: { card_line: 'lawn', zips: lawn, areas: lawn.length ? ['north_river'] : [] },
  },
});

// Where a campaign shows, as readCampaignGeoTargets returns it: Search or not, its location option, its targets.
const location = (geoId) => ({ resourceName: `customers/1/campaignCriteria/9~${geoId}`, type: 'LOCATION', geoId: String(geoId) });
const radius = (id) => ({ resourceName: `customers/1/campaignCriteria/9~${id}`, type: 'PROXIMITY', geoId: null });
const group = (id) => ({ resourceName: `customers/1/campaignCriteria/9~${id}`, type: 'LOCATION_GROUP', geoId: null });
const shows = (targets, over = {}) => ({ search: true, presenceOnly: true, targets, ...over });

/** A knex stand-in: ad_campaigns rows, a system_settings store, and a transaction that rolls back on a throw. */
function fakeConn({
  campaigns = [campaign()],
  settings = {},
  failKey = null,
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
  failCpaSpend = false,
  failMonthlySpend = false,
} = {}) {
  const store = { ...settings };
  const state = { tables: [], filters: [], attrFilters: [], monthlyCampaignIds: null, visitStatuses: null };
  const table = (target) => (name) => {
    state.tables.push(name);
    if (name === 'ad_campaigns') {
      let platformFilter = null;
      let nameFilter = null;
      const filterRows = () => campaigns.filter((c) => (
        (!platformFilter || platformFilter.includes(c.platform))
        && (!nameFilter || String(c.campaign_name || '').toLowerCase() === String(nameFilter).toLowerCase())
      ));
      const b = {
        where: (col, v) => {
          state.filters.push([col, v]);
          if (col === 'platform') platformFilter = [v];
          return b;
        },
        whereIn: (col, vals) => { if (col === 'platform') platformFilter = vals; return b; },
        whereRaw: (_sql, args) => { if (args?.[0]) nameFilter = args[0]; return b; },
        select: () => Promise.resolve(filterRows()),
        then: (resolve, reject) => Promise.resolve(filterRows()).then(resolve, reject),
      };
      return b;
    }
    if (name === 'ad_performance_daily') {
      let isMonthly = false;
      const b = {
        where: () => b,
        whereIn: (_col, ids) => { isMonthly = true; state.monthlyCampaignIds = ids; return b; },
        select: () => {
          if (failSpend || (isMonthly && failMonthlySpend) || (!isMonthly && failCpaSpend)) {
            return Promise.reject(new Error('spend read failed'));
          }
          return Promise.resolve(isMonthly && monthlySpendRows !== null ? monthlySpendRows : spendRows);
        },
      };
      return b;
    }
    if (name === 'ad_service_attribution') {
      let whereInLeadIds = false;
      const b = {
        where: (col, val) => {
          state.attrFilters.push(typeof col === 'function' ? 'callback' : [col, val]);
          if (typeof col === 'function') {
            const sub = {
              where: (c, v) => { state.attrFilters.push(['sub-where', c, v]); return sub; },
              orWhere: (fn) => {
                if (typeof fn === 'function') {
                  const orSub = {
                    whereNull: (c) => { state.attrFilters.push(['or-null', c]); return orSub; },
                    where: (c2, v2) => { state.attrFilters.push(['or-where', c2, v2]); return orSub; },
                    whereRaw: (sql, args) => { state.attrFilters.push(['or-unlinked-detail', sql, ...(args || [])]); return orSub; },
                  };
                  fn(orSub);
                }
                return sub;
              },
            };
            col(sub);
          }
          return b;
        },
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
        whereIn: (col, vals) => { if (col === 'status') state.visitStatuses = vals; return b; },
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
        where: ({ key }) => ({ first: () => Promise.resolve(key in target ? { key, value: target[key] } : null) }),
        insert: (row) => ({
          onConflict: () => ({
            merge: () => {
              if (row.key === failKey) return Promise.reject(new Error('write refused'));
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
  return { conn, store, state };
}

const saved = (store, key) => JSON.parse(store[key]);
const entryOf = (out, id) => out.campaigns.find((c) => c.campaign_id === id);

beforeEach(() => {
  jest.clearAllMocks();
  mockVisitHoldLive.mockReturnValue(false);
  mockLoadInput.mockResolvedValue({ the: 'input' });
  mockBuild.mockReturnValue(record());
  mockGoogle.readCampaignGeoTargets.mockResolvedValue(shows([]));
  mockGoogle.findPostalGeoTargets.mockResolvedValue({ 34202: '9012001', 34211: '9012002' });
});

describe('routeLineOf', () => {
  test('reads metadata.route_line from an object or from JSON text; any other value is no line', () => {
    expect(routeFill.routeLineOf({ metadata: { route_line: 'pest' } })).toBe('pest');
    expect(routeFill.routeLineOf({ metadata: '{"route_line":"lawn","budget_hold":{"mode":"stop"}}' })).toBe('lawn');
    expect(routeFill.routeLineOf({ metadata: { route_line: 'termite' } })).toBeNull();
    expect(routeFill.routeLineOf({ metadata: '{not json' })).toBeNull();
    expect(routeFill.routeLineOf({ metadata: null })).toBeNull();
    expect(routeFill.routeLineOf(undefined)).toBeNull();
  });

  test('the lines are the lines of the route-areas record', () => {
    expect(routeFill.ROUTE_LINES).toEqual(['pest', 'lawn']);
  });
});

describe('decideLine (pure)', () => {
  test('a line with ZIPs runs at base in those ZIPs; the reason names the dates, the areas and the count', () => {
    expect(routeFill.decideLine(record(), 'pest')).toEqual({
      line: 'pest',
      budget_mode: 'base',
      zips: ['34202', '34211'],
      areas: ['ranch'],
      reason: 'Route rule: pest room on 2026-11-23 and 2026-11-24 in ranch (2 ZIPs)',
    });
  });

  test('a line with no ZIPs drops to stop and names no list', () => {
    expect(routeFill.decideLine(record(), 'lawn')).toEqual({
      line: 'lawn',
      budget_mode: 'stop',
      zips: [],
      areas: [],
      reason: 'Route rule: no lawn technician with room on 2026-11-23 and 2026-11-24',
    });
  });

  test('a record without the line is an error, never a silent stop', () => {
    expect(() => routeFill.decideLine({ dates: [], lines: {} }, 'pest')).toThrow('the route record has no pest line');
  });
});

describe('diffLocations (pure)', () => {
  test('adds the wanted ids the campaign lacks and removes every location that is not wanted', () => {
    const current = [location(9012001), location(9012777), location(1015116)]; // a wanted ZIP, another ZIP, a city
    expect(routeFill.diffLocations(current, ['9012001', '9012002'])).toEqual({
      add: ['9012002'],
      remove: ['customers/1/campaignCriteria/9~9012777', 'customers/1/campaignCriteria/9~1015116'],
    });
  });

  test('a radius and a location group are removed: only a wanted place stays', () => {
    const current = [location(9012001), radius(555), group(777)];
    expect(routeFill.diffLocations(current, ['9012001'])).toEqual({
      add: [],
      remove: ['customers/1/campaignCriteria/9~555', 'customers/1/campaignCriteria/9~777'],
    });
  });

  test('an equal list changes nothing', () => {
    expect(routeFill.diffLocations([location(9012001), location(9012002)], ['9012002', '9012001'])).toEqual({ add: [], remove: [] });
  });
});

describe('recordRun', () => {
  test('with no marked campaign it still runs portfolio spend watch and skips route-areas and Google geo reads', async () => {
    const { conn, store } = fakeConn({
      campaigns: [campaign({ metadata: null }), campaign({ id: 'c-2', metadata: { route_line: 'termite' } })],
      monthlySpendRows: [{ cost: '4600.00' }],
    });
    const out = await routeFill.recordRun({ now: NOW, conn });
    expect(out).toMatchObject({
      tick: null,
      campaigns: [],
      problems: [],
      portfolio: { tripped: true, monthSpend: 4600, capDollars: 4500 },
    });
    expect(mockLoadInput).not.toHaveBeenCalled();
    expect(mockGoogle.readCampaignGeoTargets).not.toHaveBeenCalled();
    expect(mockGoogle.findPostalGeoTargets).not.toHaveBeenCalled();
    expect(JSON.parse(store[routeFill.LAST_KEY])).toMatchObject({ tick: null, campaigns: [], portfolio: { tripped: true } });
    expect(mockRaiseAdminAlert).toHaveBeenCalledWith(
      'lead',
      expect.objectContaining({ action: 'Monthly ad spend cap reached', severity: 'needs-you' }),
      expect.objectContaining({ bell: true, dedupeKey: 'ads-portfolio:monthly-cap:2026-11' }),
    );
  });

  test('only a marked campaign that is active or paused is in the record', async () => {
    mockBuild.mockReturnValue(record({ pest: ['34202'], lawn: ['34211'] }));
    const { conn } = fakeConn({
      campaigns: [
        campaign(),
        campaign({ ...LAWN, status: 'paused' }),
        campaign({ id: 'c-ended', status: 'ended' }),
        campaign({ id: 'c-plain', metadata: null }),
      ],
    });
    const out = await routeFill.recordRun({ now: NOW, conn });
    expect(out.campaigns.map((c) => [c.campaign_id, c.status, c.line])).toEqual([['c-pest', 'active', 'pest'], ['c-lawn', 'paused', 'lawn']]);
  });

  test('counts the change to the ZIP list and records the run', async () => {
    mockGoogle.readCampaignGeoTargets.mockResolvedValue(shows([location(9012001), location(9012777)]));
    const { conn, store } = fakeConn();
    const out = await routeFill.recordRun({ now: NOW, conn });

    expect(mockLoadInput).toHaveBeenCalledWith(conn, NOW);
    expect(mockBuild).toHaveBeenCalledWith({ the: 'input' });
    expect(mockGoogle.readCampaignGeoTargets).toHaveBeenCalledWith('24535212382');
    expect(out.problems).toEqual([]);
    expect(out.tick).toBe('2026-11-23T10');
    expect(entryOf(out, 'c-pest')).toMatchObject({
      line: 'pest',
      budget_mode: 'base',
      zips: ['34202', '34211'],
      targets: { ok: true, add: 1, remove: 1, unmapped: [], current: 2 },
    });

    const last = saved(store, routeFill.LAST_KEY);
    expect(last).toMatchObject({ at: NOW.toISOString(), tick: '2026-11-23T10', mode: 'shadow', dates: ['2026-11-23', '2026-11-24'] });
    expect(last.campaigns).toEqual([expect.objectContaining({
      campaign_id: 'c-pest', platform_campaign_id: '24535212382', campaign_name: 'Waves Fill - Pest (route)', status: 'active',
      line: 'pest', budget_mode: 'base', zips: ['34202', '34211'], areas: ['ranch'],
    })]);
    expect(saved(store, routeFill.HISTORY_KEY)).toEqual([{
      at: NOW.toISOString(), tick: '2026-11-23T10', mode: 'shadow',
      campaigns: [{ campaign_id: 'c-pest', line: 'pest', status: 'active', budget_mode: 'base', zips: 2, areas: ['ranch'], targets: { ok: true, add: 1, remove: 1, unmapped: 0 } }],
    }]);
  });

  test('a radius on the campaign counts as a removal: the ad would show in the ZIP list only', async () => {
    mockGoogle.readCampaignGeoTargets.mockResolvedValue(shows([location(9012001), location(9012002), radius(555)]));
    const { conn } = fakeConn();
    const out = await routeFill.recordRun({ now: NOW, conn });
    expect(entryOf(out, 'c-pest')).toMatchObject({ budget_mode: 'base', targets: { ok: true, add: 0, remove: 1, current: 3 } });
  });

  test('a list that is already right counts no change', async () => {
    mockGoogle.readCampaignGeoTargets.mockResolvedValue(shows([location(9012001), location(9012002)]));
    const { conn } = fakeConn();
    const out = await routeFill.recordRun({ now: NOW, conn });
    expect(entryOf(out, 'c-pest')).toMatchObject({ budget_mode: 'base', targets: { ok: true, add: 0, remove: 0, current: 2 } });
    expect(out.problems).toEqual([]);
  });

  // A list that is already right does not excuse a failed check: the ad would still show where it must not.
  const rightList = [location(9012001), location(9012002)];
  const FAILED_CHECKS = [
    ['is not a Search campaign in Google', shows(rightList, { search: false }), 'the Google campaign is not a Search campaign'],
    ['is not "Presence" only', shows(rightList, { presenceOnly: false }), 'the campaign location option is not "Presence": set it in Google Ads'],
    ['cannot be read', null, 'Google did not answer the location read'],
  ];

  test.each(FAILED_CHECKS)('a campaign that %s gets no base budget and is a problem', async (_name, answer, error) => {
    mockGoogle.readCampaignGeoTargets.mockResolvedValue(answer);
    const { conn, store } = fakeConn();
    const out = await routeFill.recordRun({ now: NOW, conn });
    expect(entryOf(out, 'c-pest')).toMatchObject({ budget_mode: null, targets: { ok: false, add: 0, remove: 0, error } });
    expect(saved(store, routeFill.HISTORY_KEY)[0].campaigns[0]).toMatchObject({ budget_mode: null, targets: { ok: false } });
    expect(out.problems).toEqual([`Waves Fill - Pest (route): ${error}`]);
  });

  test('a read that throws is that campaign\'s problem, not a crash', async () => {
    mockGoogle.readCampaignGeoTargets.mockRejectedValue(new Error('socket hang up'));
    const { conn } = fakeConn();
    const out = await routeFill.recordRun({ now: NOW, conn });
    expect(entryOf(out, 'c-pest')).toMatchObject({ budget_mode: null, targets: { ok: false, error: 'socket hang up' } });
    expect(out.problems).toEqual(['Waves Fill - Pest (route): socket hang up']);
  });

  test('no ZIPs means stop and the list left as it is (an empty list shows everywhere); the campaign is still checked', async () => {
    mockBuild.mockReturnValue(record({ pest: [] }));
    mockGoogle.readCampaignGeoTargets.mockResolvedValue(shows([location(9012777)]));
    const { conn } = fakeConn();
    const out = await routeFill.recordRun({ now: NOW, conn });
    expect(entryOf(out, 'c-pest')).toMatchObject({ budget_mode: 'stop', zips: [], targets: { ok: true, add: 0, remove: 0, unmapped: [], current: 1 } });
    expect(mockGoogle.findPostalGeoTargets).not.toHaveBeenCalled();
    expect(mockGoogle.readCampaignGeoTargets).toHaveBeenCalledWith('24535212382');
    expect(out.problems).toEqual([]);
  });

  test.each(FAILED_CHECKS)('on a day with no ZIPs, a campaign that %s is a problem, and its stop stands (a stop lowers the budget)', async (_name, answer, error) => {
    mockBuild.mockReturnValue(record({ pest: [] }));
    mockGoogle.readCampaignGeoTargets.mockResolvedValue(answer);
    const { conn } = fakeConn();
    const out = await routeFill.recordRun({ now: NOW, conn });
    expect(entryOf(out, 'c-pest')).toMatchObject({ budget_mode: 'stop', targets: { ok: false, error } });
    expect(out.problems).toEqual([`Waves Fill - Pest (route): ${error}`]);
  });

  test('one campaign whose locations cannot be read does not change the other campaign\'s entry', async () => {
    mockBuild.mockReturnValue(record({ pest: ['34202'], lawn: ['34211'] }));
    mockGoogle.readCampaignGeoTargets.mockResolvedValueOnce(null).mockResolvedValueOnce(shows([]));
    const { conn } = fakeConn({ campaigns: [campaign(), campaign(LAWN)] });
    const out = await routeFill.recordRun({ now: NOW, conn });
    expect(entryOf(out, 'c-pest')).toMatchObject({ budget_mode: null, targets: { ok: false } });
    expect(entryOf(out, 'c-lawn')).toMatchObject({ budget_mode: 'base', targets: { ok: true, add: 1, remove: 0 } });
    expect(out.problems).toEqual(['Waves Fill - Pest (route): Google did not answer the location read']);
  });

  test('a marked campaign with no Google campaign id cannot be checked: no base budget, and a problem', async () => {
    const { conn } = fakeConn({ campaigns: [campaign({ platform_campaign_id: null })] });
    const out = await routeFill.recordRun({ now: NOW, conn });
    expect(entryOf(out, 'c-pest')).toMatchObject({ budget_mode: null, targets: { ok: false, error: 'the campaign has no Google campaign id' } });
    expect(mockGoogle.readCampaignGeoTargets).not.toHaveBeenCalled();
    expect(out.problems).toEqual(['Waves Fill - Pest (route): the campaign has no Google campaign id']);
  });

  test('a route record that cannot be built still runs portfolio watch, records error+portfolio in last, and throws', async () => {
    mockLoadInput.mockRejectedValue(new Error('db down'));
    const { conn, store } = fakeConn({ monthlySpendRows: [{ cost: '4600.00' }] });
    await expect(routeFill.recordRun({ now: NOW, conn })).rejects.toThrow('db down');
    expect(JSON.parse(store[routeFill.LAST_KEY])).toMatchObject({
      error: 'db down',
      portfolio: { tripped: true, monthSpend: 4600 },
    });
    expect(mockRaiseAdminAlert).toHaveBeenCalledWith(
      'lead',
      expect.objectContaining({ action: 'Monthly ad spend cap reached' }),
      expect.objectContaining({ dedupeKey: 'ads-portfolio:monthly-cap:2026-11' }),
    );
  });
});

describe('recordRun: ZIP to Google location id', () => {
  test('the ZIPs of every campaign are asked from Google once for the run, and no id is stored', async () => {
    mockBuild.mockReturnValue(record({ pest: ['34202', '34211'], lawn: ['34211'] }));
    const { conn, store } = fakeConn({ campaigns: [campaign(), campaign(LAWN)] });
    await routeFill.recordRun({ now: NOW, conn });
    await routeFill.recordRun({ now: new Date(NOW.getTime() + 2 * 3600 * 1000), conn });
    // Asked again on the next run: Google can retire an id, and a stored one would then be wrong.
    expect(mockGoogle.findPostalGeoTargets.mock.calls).toEqual([[['34202', '34211']], [['34202', '34211']]]);
    expect(Object.keys(store).sort()).toEqual([routeFill.HISTORY_KEY, routeFill.LAST_KEY].sort());
  });

  test('an id from Google that is not digits is not used: that ZIP counts as one Google does not have', async () => {
    mockGoogle.findPostalGeoTargets.mockResolvedValue({ 34202: 'geoTargetConstants/1', 34211: '9012002' });
    const { conn } = fakeConn();
    const out = await routeFill.recordRun({ now: NOW, conn });
    expect(entryOf(out, 'c-pest').targets).toMatchObject({ ok: true, add: 1, unmapped: ['34202'] });
  });

  test('a ZIP Google does not have is left out and named; the rest of the list still counts', async () => {
    mockGoogle.findPostalGeoTargets.mockResolvedValue({ 34202: '9012001' });
    const { conn } = fakeConn();
    const out = await routeFill.recordRun({ now: NOW, conn });
    expect(entryOf(out, 'c-pest')).toMatchObject({ budget_mode: 'base', targets: { ok: true, add: 1, remove: 0, unmapped: ['34211'] } });
    // Named where a person reads it: the reason and a warning. Not a problem: the tick does not fail.
    expect(entryOf(out, 'c-pest').reason).toMatch(/\(2 ZIPs\); no Google location for 34211$/);
    expect(logger.warn).toHaveBeenCalledWith('[ads-route-fill] Waves Fill - Pest (route): no Google location id for ZIP 34211');
    expect(out.problems).toEqual([]);
  });

  test('when no ZIP of the list has an id there is no base budget, and the campaign is not read', async () => {
    mockGoogle.findPostalGeoTargets.mockResolvedValue({});
    const { conn } = fakeConn();
    const out = await routeFill.recordRun({ now: NOW, conn });
    expect(mockGoogle.readCampaignGeoTargets).not.toHaveBeenCalled();
    expect(entryOf(out, 'c-pest')).toMatchObject({ budget_mode: null, targets: { ok: false, unmapped: ['34202', '34211'] } });
    expect(out.problems).toEqual(['Waves Fill - Pest (route): no ZIP of the list has a Google location id']);
  });

  test('a failed lookup gives no base budget for a campaign with ZIPs; a campaign with no ZIPs keeps its stop', async () => {
    mockBuild.mockReturnValue(record({ pest: ['34202'], lawn: [] }));
    mockGoogle.findPostalGeoTargets.mockResolvedValue(null);
    const { conn } = fakeConn({ campaigns: [campaign(), campaign(LAWN)] });
    const out = await routeFill.recordRun({ now: NOW, conn });
    expect(entryOf(out, 'c-pest')).toMatchObject({ budget_mode: null, targets: { ok: false, error: 'Google did not answer the ZIP lookup' } });
    // The lawn line has no ZIPs: it needs no lookup, so its stop stands.
    expect(entryOf(out, 'c-lawn')).toMatchObject({ budget_mode: 'stop', targets: { ok: true, unmapped: [] } });
    expect(out.problems).toEqual(['Waves Fill - Pest (route): Google did not answer the ZIP lookup']);
  });
});

describe('recordRun: the saved rows', () => {
  test('a second run of the same tick replaces its history entry; another tick adds one', async () => {
    const { conn, store } = fakeConn();
    await routeFill.recordRun({ now: NOW, conn });
    await routeFill.recordRun({ now: new Date(NOW.getTime() + 4000), conn });
    expect(saved(store, routeFill.HISTORY_KEY)).toHaveLength(1);
    expect(saved(store, routeFill.HISTORY_KEY)[0].at).toBe(new Date(NOW.getTime() + 4000).toISOString());

    mockBuild.mockReturnValue(record({ tick: '2026-11-23T12' }));
    await routeFill.recordRun({ now: new Date(NOW.getTime() + 2 * 3600 * 1000), conn });
    expect(saved(store, routeFill.HISTORY_KEY).map((e) => e.tick)).toEqual(['2026-11-23T10', '2026-11-23T12']);
  });

  test('the history keeps the last 120 entries and survives a stored value that is not a list', async () => {
    const old = Array.from({ length: 130 }, (_, i) => ({ tick: `old-${i}`, campaigns: [] }));
    const full = fakeConn({ settings: { [routeFill.HISTORY_KEY]: JSON.stringify(old) } });
    await routeFill.recordRun({ now: NOW, conn: full.conn });
    const history = saved(full.store, routeFill.HISTORY_KEY);
    expect(history).toHaveLength(120);
    expect(history[0].tick).toBe('old-11');
    expect(history[119].tick).toBe('2026-11-23T10');

    const broken = fakeConn({ settings: { [routeFill.HISTORY_KEY]: '{"not":"a list"}' } });
    await routeFill.recordRun({ now: NOW, conn: broken.conn });
    expect(saved(broken.store, routeFill.HISTORY_KEY)).toHaveLength(1);
  });

  test('a save that fails writes neither row and is named as a problem; the run still comes back', async () => {
    const { conn, store } = fakeConn({ failKey: routeFill.HISTORY_KEY });
    const out = await routeFill.recordRun({ now: NOW, conn });
    expect(store[routeFill.LAST_KEY]).toBeUndefined();
    expect(store[routeFill.HISTORY_KEY]).toBeUndefined();
    expect(out.problems).toEqual(['the run was not saved: write refused']);
    expect(entryOf(out, 'c-pest')).toMatchObject({ budget_mode: 'base' });
  });
});

describe('recordRouteFill (the cron step)', () => {
  test('a clean run returns the run and logs no error', async () => {
    const { conn } = fakeConn();
    const out = await routeFill.recordRouteFill({ now: NOW, conn });
    expect(out.tick).toBe('2026-11-23T10');
    expect(logger.error).not.toHaveBeenCalled();
  });

  test('a run with no marked campaign is a clean tick', async () => {
    const { conn } = fakeConn({ campaigns: [campaign({ metadata: null })] });
    await expect(routeFill.recordRouteFill({ now: NOW, conn })).resolves.toMatchObject({
      tick: null,
      campaigns: [],
      problems: [],
      portfolio: { tripped: false },
    });
  });

  test('a run with a problem logs each problem with its tick and throws, so job_health shows the failed tick', async () => {
    mockGoogle.readCampaignGeoTargets.mockResolvedValue(null);
    const { conn, store } = fakeConn({ failKey: routeFill.HISTORY_KEY });
    await expect(routeFill.recordRouteFill({ now: NOW, conn })).rejects.toThrow(
      'route fill record: 2 problem(s) in tick 2026-11-23T10, first: Waves Fill - Pest (route): Google did not answer the location read',
    );
    expect(logger.error).toHaveBeenCalledWith('[ads-route-fill] tick 2026-11-23T10: Waves Fill - Pest (route): Google did not answer the location read');
    expect(logger.error).toHaveBeenCalledWith('[ads-route-fill] tick 2026-11-23T10: the run was not saved: write refused');
    expect(store).toEqual({});
  });
});

describe('two-phase Route Fill 38/44 ruling and guards', () => {
  test('Phase 1 (<38 weekly stops) holds static Core Corridor ZIPs', () => {
    const rec = {
      ...record(),
      core_corridor_zips: ['34201', '34202', '34211'],
      pest_route_fill_window: {
        workdays: ['2026-11-23', '2026-11-24', '2026-11-25', '2026-11-26'],
        weekly_stops: 24,
        open_day_zips: ['34202'],
        open_day_areas: ['ranch'],
      },
    };
    expect(routeFill.decideLine(rec, 'pest')).toMatchObject({
      line: 'pest',
      budget_mode: 'base',
      phase: 'core_corridor',
      weekly_stops: 24,
      zips: ['34201', '34202', '34211'],
    });

    const unstaffed = {
      ...rec,
      pest_route_fill_window: { ...rec.pest_route_fill_window, has_open_staffed_day: false },
    };
    expect(routeFill.decideLine(unstaffed, 'pest')).toMatchObject({
      line: 'pest',
      budget_mode: 'stop',
      phase: 'unscheduled',
      zips: [],
    });
  });

  test('keeps static Core Corridor ZIPs at 39 stops (< 44 floor) instead of daily ZIP swapping', () => {
    const rec = {
      ...record(),
      core_corridor_zips: ['34201', '34202', '34211'],
      pest_route_fill_window: {
        workdays: ['2026-11-23', '2026-11-24', '2026-11-25', '2026-11-26'],
        weekly_stops: 39,
        open_day_zips: ['34202', '34211'],
        open_day_areas: ['ranch'],
      },
    };
    expect(routeFill.decideLine(rec, 'pest')).toMatchObject({
      line: 'pest',
      budget_mode: 'base',
      phase: 'core_corridor',
      weekly_stops: 39,
      zips: ['34201', '34202', '34211'],
      areas: ['bradenton_west', 'north_river', 'ranch', 'sarasota', 'university'],
    });
  });

  test('Floor (>=44 weekly stops) drops to stop mode for legacy 1-tech window; multi-tech window uses open_stops', () => {
    const rec = {
      ...record(),
      core_corridor_zips: ['34201', '34202', '34211'],
      pest_route_fill_window: {
        workdays: ['2026-11-23', '2026-11-24', '2026-11-25', '2026-11-26'],
        weekly_stops: 44,
        open_day_zips: [],
        open_day_areas: [],
      },
    };
    expect(routeFill.decideLine(rec, 'pest')).toMatchObject({
      line: 'pest',
      budget_mode: 'stop',
      phase: 'floor',
      weekly_stops: 44,
      zips: [],
    });

    // Two staffed pest techs (88 slots): 44 stops (Tech #1 full, Tech #2 empty) MUST stay on base!
    const twoTech44 = {
      ...rec,
      pest_route_fill_window: {
        workdays: ['2026-11-23', '2026-11-24', '2026-11-25', '2026-11-26'],
        weekly_stops: 44,
        staffed_capacity: 88,
        open_stops: 44,
        has_open_staffed_day: true,
        open_day_zips: ['34201', '34202', '34211'],
        open_day_areas: ['ranch'],
      },
    };
    expect(routeFill.decideLine(twoTech44, 'pest')).toMatchObject({
      line: 'pest',
      budget_mode: 'base',
      phase: 'core_corridor',
      weekly_stops: 44,
      staffed_capacity: 88,
      open_stops: 44,
      zips: ['34201', '34202', '34211'],
    });

    const twoTech87 = {
      ...rec,
      pest_route_fill_window: { ...twoTech44.pest_route_fill_window, weekly_stops: 87, open_stops: 1 },
    };
    expect(routeFill.decideLine(twoTech87, 'pest')).toMatchObject({ budget_mode: 'base', open_stops: 1 });

    const twoTech88 = {
      ...rec,
      pest_route_fill_window: { ...twoTech44.pest_route_fill_window, weekly_stops: 88, open_stops: 0, has_open_staffed_day: false },
    };
    expect(routeFill.decideLine(twoTech88, 'pest')).toMatchObject({ budget_mode: 'stop', phase: 'floor', open_stops: 0 });
  });

  test('Maximize Clicks CPC cap missing or above $15 fails pre-flight; <= $15 passes', async () => {
    mockGoogle.readCampaignGeoTargets.mockResolvedValueOnce(shows([], { biddingStrategyType: 'TARGET_SPEND', cpcBidCeilingDollars: 18 }));
    const over = await routeFill.recordRun({ now: NOW, conn: fakeConn().conn });
    expect(entryOf(over, 'c-pest')).toMatchObject({
      budget_mode: null,
      targets: { ok: false, error: 'the campaign Maximize Clicks CPC cap is missing or above $15: set it in Google Ads' },
    });

    mockGoogle.readCampaignGeoTargets.mockResolvedValueOnce(shows([], { biddingStrategyType: 'TARGET_SPEND', cpcBidCeilingDollars: null }));
    const missing = await routeFill.recordRun({ now: NOW, conn: fakeConn().conn });
    expect(entryOf(missing, 'c-pest')).toMatchObject({
      budget_mode: null,
      targets: { ok: false, error: 'the campaign Maximize Clicks CPC cap is missing or above $15: set it in Google Ads' },
    });

    mockGoogle.readCampaignGeoTargets.mockResolvedValueOnce(shows([], { biddingStrategyType: 'TARGET_SPEND', cpcBidCeilingDollars: 15 }));
    const ok = await routeFill.recordRun({ now: NOW, conn: fakeConn().conn });
    expect(entryOf(ok, 'c-pest')).toMatchObject({ budget_mode: 'base', targets: { ok: true } });
  });

  test('CPA guard counts both customer-resolved and customer-less non-deleted qualified leads, excluding junk statuses', async () => {
    const { conn } = fakeConn({
      spendRows: [{ cost: '350.00' }],
      attrRows: [
        { customer_id: 'cust-1', lead_id: null, lead_date: '2026-11-10', self_booked_appointment_id: null },
        { customer_id: null, lead_id: 'lead-unlinked-cust', lead_date: '2026-11-11', self_booked_appointment_id: null },
        { customer_id: null, lead_id: 'lead-spam-sticky', lead_date: '2026-11-11', self_booked_appointment_id: null },
      ],
      customerRows: [{ id: 'cust-1', first_name: 'Ana', last_name: 'Buyer', phone: '+19415550101', email: 'a@example.com', created_at: '2026-11-10T10:00:00Z' }],
      leadRows: [
        { id: 'lead-unlinked-cust', customer_id: null, deleted_at: null, first_name: 'Pat', last_name: 'Prospect', phone: '+19415550188', email: 'pat@example.com', status: 'qualified', is_qualified: true },
        { id: 'lead-spam-sticky', customer_id: null, deleted_at: null, first_name: 'Spam', last_name: 'Sticky', phone: '+19415550189', email: 'spam@example.com', status: 'spam', is_qualified: true },
      ],
    });
    const ok = await routeFill.recordRun({ now: NOW, conn });
    expect(entryOf(ok, 'c-pest').budget_mode).toBe('base');
    const guard = await routeFill.evaluateCpaGuard(conn, campaign(), { now: NOW });
    expect(guard).toMatchObject({ tripped: false, spend: 350, qualifiedLeads: 2, wonCustomers: 0 });

    const onlySpam = fakeConn({
      spendRows: [{ cost: '350.00' }],
      attrRows: [{ customer_id: null, lead_id: 'lead-spam-sticky', lead_date: '2026-11-11', self_booked_appointment_id: null }],
      leadRows: [{ id: 'lead-spam-sticky', customer_id: null, deleted_at: null, first_name: 'Spam', last_name: 'Sticky', phone: '+19415550189', email: 'spam@example.com', status: 'spam', is_qualified: true }],
    }).conn;
    const spamGuard = await routeFill.evaluateCpaGuard(onlySpam, campaign(), { now: NOW });
    expect(spamGuard).toMatchObject({ tripped: true, spend: 350, qualifiedLeads: 0, trigger: 'zero_qualified_leads' });
  });

  test('CPA guard excludes name-only internal test contacts and repeat bookings, and stays silent in shadow mode', async () => {
    const { conn } = fakeConn({
      spendRows: [{ cost: '850.00' }],
      attrRows: [
        // Name-only internal test contact ("Adam Martinez")
        { customer_id: 'cust-test', lead_id: 'lead-1', lead_date: '2026-11-10', self_booked_appointment_id: null },
        // Soft-deleted lead even when customer_id is already populated
        { customer_id: 'cust-deleted-lead', lead_id: 'lead-deleted', lead_date: '2026-11-10', self_booked_appointment_id: null },
        // Reassigned lead: attribution snapshot points to a paid account, but lead now points to an unpaid customer
        { customer_id: 'cust-old-paid', lead_id: 'lead-reassigned', lead_date: '2026-11-10', self_booked_appointment_id: null },
        // Repeat self-booking with gclid and no lead_id
        { customer_id: 'cust-repeat', lead_id: null, lead_date: '2026-11-11', self_booked_appointment_id: 'appt-1', gclid: 'gclid-1' },
        // Prior customer organic repeat self-booking
        { customer_id: 'cust-old', lead_id: null, lead_date: '2026-11-12', self_booked_appointment_id: 'appt-2' },
      ],
      leadRows: [
        { id: 'lead-1', customer_id: 'cust-test', deleted_at: null, status: 'qualified', is_qualified: true },
        { id: 'lead-deleted', customer_id: 'cust-deleted-lead', deleted_at: '2026-11-11T00:00:00Z', status: 'qualified', is_qualified: true },
        { id: 'lead-reassigned', customer_id: 'cust-reassigned-unpaid', deleted_at: null, status: 'qualified', is_qualified: true },
      ],
      customerRows: [
        { id: 'cust-test', first_name: 'Adam', last_name: 'Martinez', phone: '+19415550111', email: 'test@example.com', created_at: '2026-11-10T10:00:00Z' },
        { id: 'cust-deleted-lead', first_name: 'Deleted', last_name: 'Lead', phone: '+19415550114', email: 'del@example.com', created_at: '2026-11-10T10:00:00Z' },
        { id: 'cust-old-paid', first_name: 'Former', last_name: 'Account', phone: '+19415550115', email: 'oldpaid@example.com', created_at: '2026-11-10T10:00:00Z' },
        { id: 'cust-reassigned-unpaid', first_name: 'Real', last_name: 'Lead', phone: '+19415550116', email: 'real@example.com', created_at: '2026-11-10T10:00:00Z' },
        { id: 'cust-repeat', first_name: 'Existing', last_name: 'Client', phone: '+19415550112', email: 'ex@example.com', created_at: '2026-11-11T10:00:00Z' },
        { id: 'cust-old', first_name: 'Older', last_name: 'Client', phone: '+19415550113', email: 'old@example.com', created_at: '2026-06-01T10:00:00Z' },
      ],
      invoiceRows: [
        { customer_id: 'cust-test', paid_at: '2026-11-11T15:00:00Z', created_at: '2026-11-11T15:00:00Z' },
        { customer_id: 'cust-deleted-lead', paid_at: '2026-11-11T15:00:00Z', created_at: '2026-11-11T15:00:00Z' },
        { customer_id: 'cust-old-paid', paid_at: '2026-11-11T15:00:00Z', created_at: '2026-11-11T15:00:00Z' },
        { customer_id: 'cust-repeat', paid_at: '2026-11-12T15:00:00Z', created_at: '2026-11-12T15:00:00Z' },
        { customer_id: 'cust-old', paid_at: '2026-11-13T15:00:00Z', created_at: '2026-11-13T15:00:00Z' },
      ],
    });
    const out = await routeFill.recordRun({ now: NOW, conn });
    expect(entryOf(out, 'c-pest')).toMatchObject({
      budget_mode: 'stop',
      zips: [],
      cpa_guard: { tripped: true, spend: 850, qualifiedLeads: 1, wonCustomers: 0, costPerWon: null },
    });
    // Truthful CPA alert fires even in shadow mode so owner is notified without live writes
    expect(mockRaiseAdminAlert).toHaveBeenCalledWith(
      'lead',
      expect.objectContaining({ action: 'Route Fill ad hit CPA guard', why: expect.stringContaining('live control is off') }),
      { bell: true, dedupeKey: 'ads-route-fill:cpa-guard:c-pest:2026-11' },
    );
  });

  test('CPA guard $300 zero-qualified-lead leading threshold stops early and passes once a real lead arrives', async () => {
    const zeroLeadConn = fakeConn({ spendRows: [{ cost: '320.00' }], attrRows: [] }).conn;
    const tripped = await routeFill.recordRun({ now: NOW, conn: zeroLeadConn });
    expect(entryOf(tripped, 'c-pest')).toMatchObject({
      budget_mode: 'stop',
      zips: [],
      cpa_guard: { tripped: true, spend: 320, qualifiedLeads: 0, trigger: 'zero_qualified_leads' },
    });

    const withLeadConn = fakeConn({
      spendRows: [{ cost: '320.00' }],
      attrRows: [{ customer_id: 'cust-1', lead_id: null, lead_date: '2026-11-10', self_booked_appointment_id: null }],
      customerRows: [{ id: 'cust-1', first_name: 'Jane', last_name: 'Prospect', phone: '+19415550199', email: 'jane@example.com', created_at: '2026-11-10T10:00:00Z' }],
    }).conn;
    const ok = await routeFill.recordRun({ now: NOW, conn: withLeadConn });
    expect(entryOf(ok, 'c-pest')).toMatchObject({ budget_mode: 'base' });
  });

  test('CPA guard counts confirmed+ customer-visible non-held booked visits as won customers', async () => {
    mockVisitHoldLive.mockReturnValue(true);
    const { conn } = fakeConn({
      spendRows: [{ cost: '850.00' }],
      attrRows: [
        { campaign_id: 'c-pest', customer_id: 'cust-1', lead_id: null, lead_date: '2026-11-10', self_booked_appointment_id: null },
        { campaign_id: 'c-pest', customer_id: 'cust-2', lead_id: null, lead_date: '2026-11-11', self_booked_appointment_id: null },
        { campaign_id: 'c-pest', customer_id: 'cust-3', lead_id: null, lead_date: '2026-11-12', self_booked_appointment_id: null },
      ],
      customerRows: [
        { id: 'cust-1', first_name: 'Ana', last_name: 'Buyer', phone: '+19415550101', email: 'a@example.com', created_at: '2026-11-10T10:00:00Z' },
        { id: 'cust-2', first_name: 'Ben', last_name: 'Buyer', phone: '+19415550102', email: 'b@example.com', created_at: '2026-11-11T10:00:00Z' },
        { id: 'cust-3', first_name: 'Cam', last_name: 'Buyer', phone: '+19415550103', email: 'c@example.com', created_at: '2026-11-12T10:00:00Z' },
      ],
      visitRows: [
        { customer_id: 'cust-1', created_at: '2026-11-11T10:00:00Z', held_at: null },
        { customer_id: 'cust-2', created_at: '2026-11-12T10:00:00Z', held_at: null },
        { customer_id: 'cust-3', created_at: '2026-11-13T10:00:00Z', held_at: '2026-11-13T12:00:00Z' },
      ],
    });
    const guard = await routeFill.evaluateCpaGuard(conn, campaign(), { now: NOW });
    expect(guard).toMatchObject({ tripped: true, spend: 850, qualifiedLeads: 3, wonCustomers: 2, costPerWon: 425 });

    const { conn: threeWonConn, state: threeWonState } = fakeConn({
      spendRows: [{ cost: '850.00' }],
      attrRows: [
        { campaign_id: 'c-pest', customer_id: 'cust-1', lead_id: null, lead_date: '2026-11-10', self_booked_appointment_id: null },
        { campaign_id: 'c-pest', customer_id: 'cust-2', lead_id: null, lead_date: '2026-11-11', self_booked_appointment_id: null },
        { campaign_id: 'c-pest', customer_id: 'cust-3', lead_id: null, lead_date: '2026-11-12', self_booked_appointment_id: null },
      ],
      customerRows: [
        { id: 'cust-1', first_name: 'Ana', last_name: 'Buyer', phone: '+19415550101', email: 'a@example.com', created_at: '2026-11-10T10:00:00Z' },
        { id: 'cust-2', first_name: 'Ben', last_name: 'Buyer', phone: '+19415550102', email: 'b@example.com', created_at: '2026-11-11T10:00:00Z' },
        { id: 'cust-3', first_name: 'Cam', last_name: 'Buyer', phone: '+19415550103', email: 'c@example.com', created_at: '2026-11-12T10:00:00Z' },
      ],
      visitRows: [
        { customer_id: 'cust-1', created_at: '2026-11-11T10:00:00Z', held_at: null },
        { customer_id: 'cust-2', created_at: '2026-11-12T10:00:00Z', held_at: null },
        { customer_id: 'cust-3', created_at: '2026-11-13T10:00:00Z', held_at: null },
      ],
    });
    const okGuard = await routeFill.evaluateCpaGuard(threeWonConn, campaign(), { now: NOW });
    expect(okGuard).toMatchObject({ tripped: false, spend: 850, qualifiedLeads: 3, wonCustomers: 3, costPerWon: 283.33 });
    expect(threeWonState.visitStatuses).toEqual(['confirmed', 'en_route', 'on_site', 'completed']);
  });

  test('requires unique campaign-name evidence for unlinked rows and validates legacy SID and duplicate bridged calls', async () => {
    const evidence = fakeConn({ campaigns: [campaign()], spendRows: [{ cost: '350.00' }] });
    await routeFill.recordRun({ now: NOW, conn: evidence.conn });
    expect(evidence.state.attrFilters).toContainEqual(['or-null', 'campaign_id']);
    expect(evidence.state.attrFilters).toContainEqual(['or-where', 'lead_source', 'google_ads']);
    expect(evidence.state.attrFilters).toContainEqual(['or-unlinked-detail', 'LOWER(lead_source_detail) = LOWER(?)', 'Waves Fill - Pest (route)']);

    const duplicateNamed = fakeConn({
      campaigns: [campaign(), campaign({ id: 'c-dup-name', metadata: {} })],
      spendRows: [{ cost: '350.00' }],
    });
    await routeFill.recordRun({ now: NOW, conn: duplicateNamed.conn });
    expect(duplicateNamed.state.attrFilters).not.toContainEqual(['or-unlinked-detail', 'LOWER(lead_source_detail) = LOWER(?)', 'Waves Fill - Pest (route)']);

    const { conn: bridgedConn } = fakeConn({
      spendRows: [{ cost: '350.00' }],
      attrRows: [{ customer_id: null, lead_id: 'lead-dup', lead_date: '2026-11-10', self_booked_appointment_id: null }],
      claimedAttrRows: [{ lead_id: 'lead-other-campaign' }],
      bridgedCallRows: [
        { processing_token: null, processing_status: 'processed', twilio_call_sid: 'CA-dup', metadata: { google_ads_call_bridge: { campaignId: '24535212382', leadMatch: { leadId: 'lead-dup' } } } },
        { processing_token: null, processing_status: 'processed', twilio_call_sid: 'CA-other', metadata: { google_ads_call_bridge: { campaignId: '24535212382', leadMatch: { leadId: 'lead-other-campaign' } } } },
        { processing_token: null, processing_status: 'processed', twilio_call_sid: 'CA-noattr', metadata: { no_attribution: true, google_ads_call_bridge: { campaignId: '24535212382', leadMatch: { leadId: 'lead-no-attr' } } } },
        { processing_token: 'tok-live', processing_status: 'processing', twilio_call_sid: 'CA-inflight', metadata: { google_ads_call_bridge: { campaignId: '24535212382', leadMatch: { leadId: 'lead-inflight' } } } },
        { processing_token: null, processing_status: 'processed', twilio_call_sid: 'CA-stale', metadata: { lead_id: 'lead-repointed-away', google_ads_call_bridge: { campaignId: '24535212382', leadMatch: { leadId: 'lead-stale-joined', strategy: 'joined_lead' } } } },
        { processing_token: null, processing_status: 'processed', twilio_call_sid: 'CA-stale-phone', metadata: { lead_id: 'lead-repointed-away', google_ads_call_bridge: { campaignId: '24535212382', leadMatch: { leadId: 'lead-stale-phone', strategy: 'phone_last10' } } } },
        { processing_token: null, processing_status: 'processed', twilio_call_sid: 'CA-stale-first', metadata: { lead_id: 'lead-elsewhere', google_ads_call_bridge: { campaignId: '24535212382', leadMatch: { leadId: 'lead-legacy-sid', strategy: 'joined_lead' } } } },
        { processing_token: null, processing_status: null, twilio_call_sid: 'CA-legacy-valid', metadata: { google_ads_call_bridge: { campaignId: '24535212382', leadMatch: { leadId: 'lead-legacy-sid', strategy: 'joined_lead' } } } },
        { processing_token: null, processing_status: 'processed', twilio_call_sid: 'CA-valid', metadata: { google_ads_call_bridge: { campaignId: '24535212382', leadMatch: { leadId: 'lead-bridged-only', strategy: 'phone_last10' } } } },
      ],
      leadRows: [
        { id: 'lead-dup', customer_id: null, deleted_at: null, first_name: 'Dup', last_name: 'Lead', phone: '+19415550171', email: 'd@example.com', status: 'qualified', is_qualified: true },
        { id: 'lead-other-campaign', customer_id: null, deleted_at: null, first_name: 'Other', last_name: 'Claim', phone: '+19415550172', email: 'o@example.com', status: 'qualified', is_qualified: true },
        { id: 'lead-no-attr', customer_id: null, deleted_at: null, first_name: 'No', last_name: 'Attr', phone: '+19415550173', email: 'na@example.com', status: 'qualified', is_qualified: true },
        { id: 'lead-inflight', customer_id: null, deleted_at: null, first_name: 'In', last_name: 'Flight', phone: '+19415550174', email: 'if@example.com', status: 'qualified', is_qualified: true },
        { id: 'lead-stale-joined', customer_id: null, deleted_at: null, first_name: 'Stale', last_name: 'Join', phone: '+19415550175', email: 'sj@example.com', status: 'qualified', is_qualified: true, twilio_call_sid: 'CA-stale' },
        { id: 'lead-stale-phone', customer_id: null, deleted_at: null, first_name: 'Stale', last_name: 'Phone', phone: '+19415550178', email: 'sp@example.com', status: 'qualified', is_qualified: true },
        { id: 'lead-legacy-sid', customer_id: null, deleted_at: null, first_name: 'Legacy', last_name: 'Sid', phone: '+19415550177', email: 'ls@example.com', status: 'qualified', is_qualified: true, twilio_call_sid: 'CA-legacy-valid' },
        { id: 'lead-bridged-only', customer_id: null, deleted_at: null, first_name: 'New', last_name: 'Call', phone: '+19415550176', email: 'n@example.com', status: 'qualified', is_qualified: true },
      ],
    });
    const guard = await routeFill.evaluateCpaGuard(bridgedConn, campaign(), { now: NOW });
    expect(guard).toMatchObject({ tripped: false, spend: 350, qualifiedLeads: 3, wonCustomers: 0 });
  });

  test('monthly $4,500 portfolio ceiling includes all Google Ads types (Search, PMax, Display) + LSA + Meta and forces stop mode', async () => {
    const scoped = fakeConn({
      campaigns: [
        campaign(),
        { id: 'c-lsa', platform: 'google_lsa', campaign_type: null, status: 'active', metadata: {} },
        { id: 'c-pmax', platform: 'google_ads', campaign_type: 'PERFORMANCE_MAX', status: 'active', metadata: {} },
        { id: 'c-disp', platform: 'google_ads', campaign_type: 'DISPLAY', status: 'active', metadata: {} },
        { id: 'c-meta', platform: 'facebook', campaign_type: null, status: 'paused', metadata: {} },
      ],
      spendRows: [{ cost: '100.00' }],
      monthlySpendRows: [{ cost: '4499.99' }],
      jobHealthRows: [
        { job_name: 'google-ads-sync', last_status: 'success', last_success_at: NOW.toISOString() },
        { job_name: 'google-lsa-sync', last_status: 'success', last_success_at: NOW.toISOString() },
        { job_name: 'meta-ads-campaigns', last_status: 'success', last_success_at: NOW.toISOString() },
        { job_name: 'meta-ads-performance', last_status: 'success', last_success_at: NOW.toISOString() },
      ],
    });
    const underRun = await routeFill.recordRun({ now: NOW, conn: scoped.conn });
    expect(entryOf(underRun, 'c-pest').budget_mode).toBe('base');
    expect(scoped.state.monthlyCampaignIds).toEqual(['c-pest', 'c-lsa', 'c-pmax', 'c-disp', 'c-meta']);

    const over = fakeConn({ spendRows: [{ cost: '100.00' }], monthlySpendRows: [{ cost: '2600.00' }, { cost: '1900.00' }] }).conn;
    const overRun = await routeFill.recordRun({ now: NOW, conn: over });
    expect(entryOf(overRun, 'c-pest')).toMatchObject({
      budget_mode: 'stop',
      zips: [],
      monthly_cap_guard: { tripped: true, monthSpend: 4500, capDollars: 4500 },
    });
  });

  test('preserves a confirmed spend-guard stop even when the other spend guard fails to read', async () => {
    const cpaStopsMonthlyFails = fakeConn({ spendRows: [{ cost: '350.00' }], attrRows: [], failMonthlySpend: true }).conn;
    const run1 = await routeFill.recordRun({ now: NOW, conn: cpaStopsMonthlyFails });
    expect(entryOf(run1, 'c-pest')).toMatchObject({
      budget_mode: 'stop',
      cpa_guard: { tripped: true, trigger: 'zero_qualified_leads' },
    });

    const cpaFailsMonthlyStops = fakeConn({ failCpaSpend: true, monthlySpendRows: [{ cost: '4600.00' }] }).conn;
    const run2 = await routeFill.recordRun({ now: NOW, conn: cpaFailsMonthlyStops });
    expect(entryOf(run2, 'c-pest')).toMatchObject({
      budget_mode: 'stop',
      monthly_cap_guard: { tripped: true, monthSpend: 4600, capDollars: 4500 },
    });
  });
});
