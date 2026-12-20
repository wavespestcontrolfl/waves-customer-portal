/**
 * Google Ads read functions of the route fill record (services/ads/route-fill.js): read where a campaign shows, and
 * find the Google id of a ZIP code. Neither writes: the stub Customer below has no mutate function, so a write would
 * throw. The library and its enums are the REAL google-ads-api, as in ads-negative-google-writes.test.js.
 */
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../models/db', () => jest.fn());

const mockCustomer = { query: jest.fn() };
jest.mock('google-ads-api', () => {
  const actual = jest.requireActual('google-ads-api');
  return { ...actual, GoogleAdsApi: jest.fn(() => ({ Customer: () => mockCustomer })) };
});

const { enums } = require('google-ads-api');
const logger = require('../services/logger');
const GoogleAds = require('../services/ads/google-ads');

const env = { ...process.env };
beforeEach(() => {
  jest.clearAllMocks();
  process.env.GOOGLE_ADS_CLIENT_ID = 'id';
  process.env.GOOGLE_ADS_CLIENT_SECRET = 'secret';
  process.env.GOOGLE_ADS_DEVELOPER_TOKEN = 'dev';
  process.env.GOOGLE_ADS_REFRESH_TOKEN = 'refresh';
  process.env.GOOGLE_ADS_CUSTOMER_ID = '1234567890';
});
afterAll(() => { process.env = env; });

const oneLine = (text) => text.replace(/\s+/g, ' ').trim();

describe('readCampaignGeoTargets', () => {
  const SEARCH = enums.AdvertisingChannelType.SEARCH;
  const campaignRow = (option, channel = SEARCH) => [{
    campaign: { id: 9000000001, advertising_channel_type: channel, geo_target_type_setting: { positive_geo_target_type: option } },
  }];
  const criterion = (id, type, geo) => ({ campaign_criterion: { resource_name: `customers/1234567890/campaignCriteria/9000000001~${id}`, type, location: geo ? { geo_target_constant: `geoTargetConstants/${geo}` } : null } });

  test('reads the channel, the location option and every positive place, radius and location group of the campaign', async () => {
    mockCustomer.query
      .mockResolvedValueOnce(campaignRow(enums.PositiveGeoTargetType.PRESENCE))
      .mockResolvedValueOnce([
        criterion(9012001, enums.CriterionType.LOCATION, 9012001),
        criterion(555, enums.CriterionType.PROXIMITY),
        criterion(777, enums.CriterionType.LOCATION_GROUP),
      ]);
    const out = await GoogleAds.readCampaignGeoTargets('9000000001');
    expect(out).toEqual({
      search: true,
      presenceOnly: true,
      targets: [
        { resourceName: 'customers/1234567890/campaignCriteria/9000000001~9012001', type: 'LOCATION', geoId: '9012001' },
        { resourceName: 'customers/1234567890/campaignCriteria/9000000001~555', type: 'PROXIMITY', geoId: null },
        { resourceName: 'customers/1234567890/campaignCriteria/9000000001~777', type: 'LOCATION_GROUP', geoId: null },
      ],
    });
    expect(oneLine(mockCustomer.query.mock.calls[0][0])).toBe(
      'SELECT campaign.id, campaign.advertising_channel_type, campaign.geo_target_type_setting.positive_geo_target_type, '
      + 'campaign.bidding_strategy_type, campaign.bidding_strategy, campaign.target_spend.cpc_bid_ceiling_micros, '
      + 'campaign.network_settings.target_search_network, campaign.network_settings.target_content_network, '
      + 'campaign_budget.explicitly_shared FROM campaign WHERE campaign.id = 9000000001',
    );
    expect(oneLine(mockCustomer.query.mock.calls[1][0])).toBe(
      'SELECT campaign.id, campaign_criterion.resource_name, campaign_criterion.type, campaign_criterion.location.geo_target_constant FROM campaign_criterion '
      + "WHERE campaign.id = 9000000001 AND campaign_criterion.type IN ('LOCATION', 'PROXIMITY', 'LOCATION_GROUP') AND campaign_criterion.negative = FALSE AND campaign_criterion.status != 'REMOVED'",
    );
  });

  test.each([
    ['PRESENCE_OR_INTEREST (Google\'s default)', enums.PositiveGeoTargetType.PRESENCE_OR_INTEREST],
    ['SEARCH_INTEREST', enums.PositiveGeoTargetType.SEARCH_INTEREST],
    ['a missing option', undefined],
  ])('%s is not presence only', async (_name, option) => {
    mockCustomer.query.mockResolvedValueOnce(campaignRow(option)).mockResolvedValueOnce([]);
    expect(await GoogleAds.readCampaignGeoTargets('9000000001')).toEqual({ search: true, presenceOnly: false, targets: [] });
  });

  test.each([
    ['PERFORMANCE_MAX', enums.AdvertisingChannelType.PERFORMANCE_MAX],
    ['DISPLAY', enums.AdvertisingChannelType.DISPLAY],
    ['a missing channel', null],
  ])('%s is not a Search campaign, whatever the local row says', async (_name, channel) => {
    mockCustomer.query.mockResolvedValueOnce(campaignRow(enums.PositiveGeoTargetType.PRESENCE, channel)).mockResolvedValueOnce([]);
    expect(await GoogleAds.readCampaignGeoTargets('9000000001')).toEqual({ search: false, presenceOnly: true, targets: [] });
  });

  test('the library\'s enum values are the ones this code compares with', () => {
    expect(enums.PositiveGeoTargetType.PRESENCE).toBe(7);
    expect(enums.AdvertisingChannelType.SEARCH).toBe(2);
    expect([enums.CriterionType[7], enums.CriterionType[17], enums.CriterionType[31]]).toEqual(['LOCATION', 'PROXIMITY', 'LOCATION_GROUP']);
  });

  test('no targets is an empty list, not a failure', async () => {
    mockCustomer.query.mockResolvedValueOnce(campaignRow(enums.PositiveGeoTargetType.PRESENCE)).mockResolvedValueOnce([]);
    expect(await GoogleAds.readCampaignGeoTargets('9000000001')).toEqual({ search: true, presenceOnly: true, targets: [] });
  });

  test('reads Maximize Clicks bidding strategy and CPC cap when present', async () => {
    mockCustomer.query
      .mockResolvedValueOnce([{
        campaign: {
          id: 9000000001,
          advertising_channel_type: SEARCH,
          geo_target_type_setting: { positive_geo_target_type: enums.PositiveGeoTargetType.PRESENCE },
          bidding_strategy_type: enums.BiddingStrategyType.TARGET_SPEND,
          target_spend: { cpc_bid_ceiling_micros: 15000000 },
        },
      }])
      .mockResolvedValueOnce([]);
    expect(await GoogleAds.readCampaignGeoTargets('9000000001')).toEqual({
      search: true,
      presenceOnly: true,
      targets: [],
      biddingStrategyType: 'TARGET_SPEND',
      cpcBidCeilingDollars: 15,
    });

    mockCustomer.query
      .mockResolvedValueOnce([{
        campaign: {
          id: 9000000001,
          advertising_channel_type: SEARCH,
          geo_target_type_setting: { positive_geo_target_type: enums.PositiveGeoTargetType.PRESENCE },
          bidding_strategy_type: enums.BiddingStrategyType.TARGET_SPEND,
          target_spend: {},
        },
      }])
      .mockResolvedValueOnce([]);
    expect(await GoogleAds.readCampaignGeoTargets('9000000001')).toEqual({
      search: true,
      presenceOnly: true,
      targets: [],
      biddingStrategyType: 'TARGET_SPEND',
      cpcBidCeilingDollars: null,
    });
  });

  test('reads portfolio Maximize Clicks CPC cap from referenced bidding_strategy when campaign target_spend is unset', async () => {
    mockCustomer.query
      .mockResolvedValueOnce([{
        campaign: {
          id: 9000000001,
          advertising_channel_type: SEARCH,
          geo_target_type_setting: { positive_geo_target_type: enums.PositiveGeoTargetType.PRESENCE },
          bidding_strategy_type: enums.BiddingStrategyType.TARGET_SPEND,
          bidding_strategy: 'customers/1234567890/biddingStrategies/777',
          target_spend: {},
        },
      }])
      .mockResolvedValueOnce([{ bidding_strategy: { id: 777, target_spend: { cpc_bid_ceiling_micros: 15000000 } } }])
      .mockResolvedValueOnce([]);
    expect(await GoogleAds.readCampaignGeoTargets('9000000001')).toEqual({
      search: true,
      presenceOnly: true,
      targets: [],
      biddingStrategyType: 'TARGET_SPEND',
      cpcBidCeilingDollars: 15,
      isPortfolioBidding: true,
    });
    expect(oneLine(mockCustomer.query.mock.calls[1][0])).toBe(
      'SELECT bidding_strategy.id, bidding_strategy.target_spend.cpc_bid_ceiling_micros FROM bidding_strategy WHERE bidding_strategy.id = 777',
    );
  });

  test.each([
    ['no location id', null],
    ['a location id that is not digits', 'geoTargetConstants/abc'],
  ])('a place with %s makes the whole read null: it could not be compared with a wanted ZIP', async (_name, constant) => {
    mockCustomer.query
      .mockResolvedValueOnce(campaignRow(enums.PositiveGeoTargetType.PRESENCE))
      .mockResolvedValueOnce([
        criterion(9012001, enums.CriterionType.LOCATION, 9012001),
        { campaign_criterion: { resource_name: 'customers/1234567890/campaignCriteria/9000000001~9012002', type: enums.CriterionType.LOCATION, location: constant ? { geo_target_constant: constant } : null } },
      ]);
    expect(await GoogleAds.readCampaignGeoTargets('9000000001')).toBeNull();
  });

  test('an unknown campaign, a target with no resource name, and a failed read are all null', async () => {
    mockCustomer.query.mockResolvedValueOnce([]);
    expect(await GoogleAds.readCampaignGeoTargets('9000000001')).toBeNull();

    mockCustomer.query.mockResolvedValueOnce(campaignRow(enums.PositiveGeoTargetType.PRESENCE)).mockResolvedValueOnce([{ campaign_criterion: { type: enums.CriterionType.PROXIMITY } }]);
    expect(await GoogleAds.readCampaignGeoTargets('9000000001')).toBeNull();

    mockCustomer.query.mockRejectedValueOnce(new Error('quota'));
    expect(await GoogleAds.readCampaignGeoTargets('9000000001')).toBeNull();
    expect(logger.error).toHaveBeenCalledWith('[google-ads] readCampaignGeoTargets failed: quota');
  });

  test('a campaign id that is not digits is refused before any query', async () => {
    expect(await GoogleAds.readCampaignGeoTargets('1 OR campaign.id > 0')).toBeNull();
    expect(await GoogleAds.readCampaignGeoTargets(null)).toBeNull();
    expect(mockCustomer.query).not.toHaveBeenCalled();
  });
});

describe('findPostalGeoTargets', () => {
  const row = (name, id, over = {}) => ({ geo_target_constant: { id, name, canonical_name: `${name},Florida,United States`, status: enums.GeoTargetConstantStatus.ENABLED, ...over } });

  test('asks for US postal codes by name and returns ZIP -> id', async () => {
    mockCustomer.query.mockResolvedValue([row('34202', 9012001), row('34211', 9012002)]);
    expect(await GoogleAds.findPostalGeoTargets(['34202', '34211', '34202'])).toEqual({ 34202: '9012001', 34211: '9012002' });
    expect(oneLine(mockCustomer.query.mock.calls[0][0])).toBe(
      'SELECT geo_target_constant.id, geo_target_constant.name, geo_target_constant.canonical_name, geo_target_constant.status FROM geo_target_constant '
      + "WHERE geo_target_constant.country_code = 'US' AND geo_target_constant.target_type = 'Postal Code' AND geo_target_constant.name IN ('34202', '34211')",
    );
  });

  test('takes only an enabled target whose canonical name starts with the ZIP it was asked for', async () => {
    mockCustomer.query.mockResolvedValue([
      row('34202', 9012001, { status: enums.GeoTargetConstantStatus.REMOVAL_PLANNED }),
      row('34211', 9012002, { canonical_name: 'Elsewhere,Florida,United States' }),
      row('99999', 9099999),
      row('34219', 9012003),
    ]);
    expect(await GoogleAds.findPostalGeoTargets(['34202', '34211', '34219'])).toEqual({ 34219: '9012003' });
  });

  test('a value that is not a 5-digit ZIP never reaches the query; nothing valid asks nothing', async () => {
    mockCustomer.query.mockResolvedValue([]);
    expect(await GoogleAds.findPostalGeoTargets(["34202' OR 1=1", '3420', '34202-1234', null])).toEqual({});
    expect(await GoogleAds.findPostalGeoTargets([])).toEqual({});
    expect(mockCustomer.query).not.toHaveBeenCalled();
  });

  test('a failed lookup is null', async () => {
    mockCustomer.query.mockRejectedValue(new Error('quota'));
    expect(await GoogleAds.findPostalGeoTargets(['34202'])).toBeNull();
  });
});

describe('syncCampaignZipTargets', () => {
  beforeEach(() => {
    mockCustomer.mutateResources = jest.fn().mockResolvedValue({});
  });
  afterEach(() => {
    delete mockCustomer.mutateResources;
  });

  test('creates new LOCATION targets before removing old criteria in one mutate call', async () => {
    const out = await GoogleAds.syncCampaignZipTargets('9000000001', {
      addGeoIds: ['9012002', '9012002'],
      removeResourceNames: ['customers/1234567890/campaignCriteria/9000000001~9012777'],
    });
    expect(out).toEqual({ ok: true, added: 1, removed: 1 });
    expect(mockCustomer.mutateResources).toHaveBeenCalledTimes(1);
    expect(mockCustomer.mutateResources).toHaveBeenCalledWith([
      {
        entity: 'campaign_criterion',
        operation: 'create',
        resource: {
          campaign: 'customers/1234567890/campaigns/9000000001',
          negative: false,
          location: { geo_target_constant: 'geoTargetConstants/9012002' },
        },
      },
      {
        entity: 'campaign_criterion',
        operation: 'remove',
        resource: 'customers/1234567890/campaignCriteria/9000000001~9012777',
      },
    ]);
  });

  test('no-ops immediately when both addGeoIds and removeResourceNames are empty', async () => {
    const out = await GoogleAds.syncCampaignZipTargets('9000000001', { addGeoIds: [], removeResourceNames: [] });
    expect(out).toEqual({ ok: true, added: 0, removed: 0 });
    expect(mockCustomer.mutateResources).not.toHaveBeenCalled();
  });

  test('refuses invalid campaign id, geo id, or criterion resource name before mutating', async () => {
    expect(await GoogleAds.syncCampaignZipTargets('bad-id', { addGeoIds: ['9012002'] })).toBeNull();
    expect(await GoogleAds.syncCampaignZipTargets('9000000001', { addGeoIds: ['geoTargetConstants/1'] })).toBeNull();
    expect(await GoogleAds.syncCampaignZipTargets('9000000001', { removeResourceNames: ['invalid-resource'] })).toBeNull();
    expect(mockCustomer.mutateResources).not.toHaveBeenCalled();
  });

  test('returns null and logs on API error without throwing', async () => {
    mockCustomer.mutateResources.mockRejectedValueOnce(new Error('mutate refused'));
    const out = await GoogleAds.syncCampaignZipTargets('9000000001', { addGeoIds: ['9012002'] });
    expect(out).toBeNull();
    expect(logger.error).toHaveBeenCalledWith('[google-ads] syncCampaignZipTargets failed: mutate refused');
  });

  test('verifyReadback confirms live targets match after mutation and returns null on mismatch', async () => {
    const campaignRow = [{
      campaign: {
        id: 9000000001,
        advertising_channel_type: enums.AdvertisingChannelType.SEARCH,
        geo_target_type_setting: { positive_geo_target_type: enums.PositiveGeoTargetType.PRESENCE },
      },
    }];
    const criterionRow = (geo) => ({
      campaign_criterion: {
        resource_name: `customers/1234567890/campaignCriteria/9000000001~${geo}`,
        type: enums.CriterionType.LOCATION,
        location: { geo_target_constant: `geoTargetConstants/${geo}` },
      },
    });

    // Matching read-back: added 9012002 present, removed 9012777 gone.
    mockCustomer.query
      .mockResolvedValueOnce(campaignRow)
      .mockResolvedValueOnce([criterionRow(9012001), criterionRow(9012002)]);
    const ok = await GoogleAds.syncCampaignZipTargets('9000000001', {
      addGeoIds: ['9012002'],
      removeResourceNames: ['customers/1234567890/campaignCriteria/9000000001~9012777'],
      verifyReadback: true,
    });
    expect(ok).toEqual({ ok: true, added: 1, removed: 1, verified: true });

    // Mismatched read-back: removed criterion still present -> preserves mutated flag for caller cooldown.
    mockCustomer.query
      .mockResolvedValueOnce(campaignRow)
      .mockResolvedValueOnce([criterionRow(9012001), criterionRow(9012002), criterionRow(9012777)]);
    const bad = await GoogleAds.syncCampaignZipTargets('9000000001', {
      addGeoIds: ['9012002'],
      removeResourceNames: ['customers/1234567890/campaignCriteria/9000000001~9012777'],
      verifyReadback: true,
    });
    expect(bad).toEqual({ ok: false, mutated: true, readbackFailed: true, added: 1, removed: 1 });
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('read-back mismatch'));
  });
});

describe('pauseCampaign with verifyReadback', () => {
  beforeEach(() => {
    mockCustomer.mutateResources = jest.fn().mockResolvedValue({});
  });
  afterEach(() => {
    delete mockCustomer.mutateResources;
  });

  test('pauses an active campaign and verifies PAUSED on read-back', async () => {
    mockCustomer.query
      .mockResolvedValueOnce([{ campaign: { id: 9000000001, status: enums.CampaignStatus.ENABLED } }])
      .mockResolvedValueOnce([{ campaign: { id: 9000000001, status: enums.CampaignStatus.PAUSED } }]);
    const out = await GoogleAds.pauseCampaign('9000000001', { verifyReadback: true });
    expect(out).toEqual({
      success: true,
      verified: true,
      platformCampaignId: '9000000001',
      status: 'paused',
      previousStatus: 'active',
    });
    expect(mockCustomer.mutateResources).toHaveBeenCalledTimes(1);
  });

  test('no-ops without mutating when campaign is already PAUSED on Google', async () => {
    mockCustomer.query.mockResolvedValueOnce([{ campaign: { id: 9000000001, status: enums.CampaignStatus.PAUSED } }]);
    const out = await GoogleAds.pauseCampaign('9000000001', { verifyReadback: true });
    expect(out).toEqual({
      success: true,
      noop: true,
      verified: true,
      platformCampaignId: '9000000001',
      status: 'paused',
      previousStatus: 'paused',
    });
    expect(mockCustomer.mutateResources).not.toHaveBeenCalled();
  });

  test('reports mutated + readbackFailed when campaign still reads ENABLED or read-back throws', async () => {
    mockCustomer.query
      .mockResolvedValueOnce([{ campaign: { id: 9000000001, status: enums.CampaignStatus.ENABLED } }])
      .mockResolvedValueOnce([{ campaign: { id: 9000000001, status: enums.CampaignStatus.ENABLED } }]);
    const mismatch = await GoogleAds.pauseCampaign('9000000001', { verifyReadback: true });
    expect(mismatch).toEqual({
      success: false,
      mutated: true,
      readbackFailed: true,
      platformCampaignId: '9000000001',
      status: 'unknown',
      previousStatus: 'active',
    });

    mockCustomer.query
      .mockResolvedValueOnce([{ campaign: { id: 9000000001, status: enums.CampaignStatus.ENABLED } }])
      .mockRejectedValueOnce(new Error('timeout'));
    const readbackErr = await GoogleAds.pauseCampaign('9000000001', { verifyReadback: true });
    expect(readbackErr).toMatchObject({ success: false, mutated: true, readbackFailed: true });

    expect(await GoogleAds.pauseCampaign('bad-id', { verifyReadback: true })).toBeNull();
  });
});

describe('updateBudget expectedBudgetDollars live-drift check', () => {
  beforeEach(() => {
    mockCustomer.mutateResources = jest.fn().mockResolvedValue({});
  });
  afterEach(() => {
    delete mockCustomer.mutateResources;
  });

  test('refuses to mutate when live Google budget drifted from expectedBudgetDollars (protects manual edits)', async () => {
    mockCustomer.query.mockResolvedValueOnce([{
      campaign: { id: 9000000001, campaign_budget: 'customers/1234567890/campaignBudgets/1' },
      campaign_budget: { explicitly_shared: false, amount_micros: 5000000 }, // owner changed $0.30 -> $5.00
    }]);
    const out = await GoogleAds.updateBudget('9000000001', 10, { expectedBudgetDollars: 0.3, verifyReadback: true });
    expect(out).toMatchObject({ success: false, noop: true, mismatch: true, dailyBudget: 5, previousDailyBudget: 5 });
    expect(mockCustomer.mutateResources).not.toHaveBeenCalled();

    // Adjacent 1-cent edits ($0.29 and $0.31 vs expected $0.30) MUST also refuse mutation (exact integer-cent equality)!
    for (const [micros, dollars] of [[290000, 0.29], [310000, 0.31]]) {
      mockCustomer.query.mockResolvedValueOnce([{
        campaign: { id: 9000000001, campaign_budget: 'customers/1234567890/campaignBudgets/1' },
        campaign_budget: { explicitly_shared: false, amount_micros: micros },
      }]);
      const adj = await GoogleAds.updateBudget('9000000001', 10, { expectedBudgetDollars: 0.3, verifyReadback: true });
      expect(adj).toMatchObject({ success: false, noop: true, mismatch: true, dailyBudget: dollars });
      expect(mockCustomer.mutateResources).not.toHaveBeenCalled();
    }

    // Standalone isSearchCampaign verifies Search vs non-Search vs failure independently of geo/bidding queries
    mockCustomer.query.mockResolvedValueOnce([{ campaign: { advertising_channel_type: enums.AdvertisingChannelType.SEARCH } }]);
    expect(await GoogleAds.isSearchCampaign('9000000001')).toBe(true);
    mockCustomer.query.mockResolvedValueOnce([{ campaign: { advertising_channel_type: enums.AdvertisingChannelType.PERFORMANCE_MAX } }]);
    expect(await GoogleAds.isSearchCampaign('9000000001')).toBe(false);
    mockCustomer.query.mockRejectedValueOnce(new Error('timeout'));
    expect(await GoogleAds.isSearchCampaign('9000000001')).toBeNull();
  });
});
