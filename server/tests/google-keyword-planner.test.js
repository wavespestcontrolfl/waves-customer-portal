jest.mock('../services/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));

const mockGetCustomer = jest.fn();
jest.mock('../services/ads/google-ads', () => ({
  getCustomer: (...args) => mockGetCustomer(...args),
}));

const planner = require('../services/ads/google-keyword-planner');

const ORIG_ENV = { ...process.env };

function setConfiguredEnv() {
  process.env.GOOGLE_ADS_DEVELOPER_TOKEN = 'dev-tok';
  process.env.GOOGLE_ADS_CLIENT_ID = 'client-id';
  process.env.GOOGLE_ADS_CLIENT_SECRET = 'client-secret';
  process.env.GOOGLE_ADS_REFRESH_TOKEN = 'refresh-tok';
  process.env.GOOGLE_ADS_CUSTOMER_ID = '123-456-7890';
}

function clearAdsEnv() {
  delete process.env.GOOGLE_ADS_DEVELOPER_TOKEN;
  delete process.env.GOOGLE_ADS_CLIENT_ID;
  delete process.env.GOOGLE_ADS_CLIENT_SECRET;
  delete process.env.GOOGLE_ADS_REFRESH_TOKEN;
  delete process.env.GOOGLE_ADS_CUSTOMER_ID;
}

beforeEach(() => {
  jest.clearAllMocks();
  process.env = { ...ORIG_ENV };
  clearAdsEnv();
});

afterAll(() => {
  process.env = ORIG_ENV;
});

describe('google-keyword-planner', () => {
  test('returns configured: false without calling Google Ads when credentials are missing', async () => {
    const out = await planner.generateKeywordIdeas({ keywords: ['pest control bradenton'] });

    expect(out.configured).toBe(false);
    expect(out.ideas).toEqual([]);
    expect(out.nextPageToken).toBeNull();
    expect(out.totalSize).toBe(0);
    expect(out.language).toBe('languageConstants/1000');
    expect(out.geoTargetConstants).toEqual(planner.DEFAULT_SWFL_GEO_TARGET_CONSTANTS);
    expect(mockGetCustomer).not.toHaveBeenCalled();
  });

  test('queries KeywordPlanIdeaService with SWFL geo defaults and normalizes results', async () => {
    setConfiguredEnv();
    const generateKeywordIdeasMock = jest.fn().mockResolvedValue({
      results: [
        {
          text: 'pest control bradenton',
          keyword_idea_metrics: {
            avg_monthly_searches: 1300,
            competition: 4, // HIGH
            low_top_of_page_bid_micros: 6450000,
            high_top_of_page_bid_micros: 18750000,
            monthly_search_volumes: [
              { year: 2026, month: 6, monthly_searches: 1600 },
              { year: 2026, month: 'JUNE', monthly_searches: 1500 },
            ],
          },
        },
        {
          text: 'termite inspection sarasota',
          keyword_idea_metrics: {
            avg_monthly_searches: 390,
            competition: 'MEDIUM',
            low_top_of_page_bid_micros: null,
            high_top_of_page_bid_micros: 12345678,
            monthly_search_volumes: [],
          },
        },
      ],
      next_page_token: 'next-tok-1',
      total_size: 2,
    });
    mockGetCustomer.mockReturnValue({
      keywordPlanIdeas: { generateKeywordIdeas: generateKeywordIdeasMock },
    });

    const out = await planner.generateKeywordIdeas({
      keywords: [' pest control bradenton ', 'Pest Control Bradenton', 'termite inspection sarasota'],
      pageSize: 25,
    });

    expect(generateKeywordIdeasMock).toHaveBeenCalledTimes(1);
    expect(generateKeywordIdeasMock).toHaveBeenCalledWith({
      customer_id: '1234567890',
      language: 'languageConstants/1000',
      geo_target_constants: planner.DEFAULT_SWFL_GEO_TARGET_CONSTANTS,
      include_adult_keywords: false,
      keyword_plan_network: 'GOOGLE_SEARCH',
      page_size: 25,
      keyword_seed: {
        keywords: ['pest control bradenton', 'termite inspection sarasota'],
      },
    });

    expect(out).toEqual({
      configured: true,
      nextPageToken: 'next-tok-1',
      totalSize: 2,
      language: 'languageConstants/1000',
      geoTargetConstants: planner.DEFAULT_SWFL_GEO_TARGET_CONSTANTS,
      ideas: [
        {
          keyword: 'pest control bradenton',
          avgMonthlySearches: 1300,
          competition: 'HIGH',
          lowTopOfPageBidDollars: 6.45,
          highTopOfPageBidDollars: 18.75,
          monthlySearchVolumes: [
            { year: 2026, month: 'MAY', monthlySearches: 1600 },
            { year: 2026, month: 'JUNE', monthlySearches: 1500 },
          ],
        },
        {
          keyword: 'termite inspection sarasota',
          avgMonthlySearches: 390,
          competition: 'MEDIUM',
          lowTopOfPageBidDollars: null,
          highTopOfPageBidDollars: 12.35,
          monthlySearchVolumes: [],
        },
      ],
    });
  });

  test('supports preset geo targets, numeric IDs, url_seed, and keyword_and_url_seed', async () => {
    setConfiguredEnv();
    const generateKeywordIdeasMock = jest.fn().mockResolvedValue({ results: [] });
    mockGetCustomer.mockReturnValue({
      keywordPlanIdeas: { generateKeywordIdeas: generateKeywordIdeasMock },
    });

    await planner.generateKeywordIdeas({
      url: 'https://wavespestcontrol.com/bradenton-pest-control/',
      geoTargets: ['bradenton', 'lakewood-ranch', '9057283', 'geoTargetConstants/1015223'],
    });
    expect(generateKeywordIdeasMock).toHaveBeenLastCalledWith(expect.objectContaining({
      geo_target_constants: [
        'geoTargetConstants/1014963',
        'geoTargetConstants/9196651',
        'geoTargetConstants/9057283',
        'geoTargetConstants/1015223',
      ],
      url_seed: { url: 'https://wavespestcontrol.com/bradenton-pest-control/' },
    }));

    await planner.generateKeywordIdeas({
      keywords: ['lawn care sarasota'],
      url: 'https://wavespestcontrol.com/lawn-care/',
      pageToken: 'page-2',
    });
    expect(generateKeywordIdeasMock).toHaveBeenLastCalledWith(expect.objectContaining({
      keyword_and_url_seed: {
        keywords: ['lawn care sarasota'],
        url: 'https://wavespestcontrol.com/lawn-care/',
      },
      page_token: 'page-2',
    }));
  });

  test('validates missing seeds, invalid URLs, invalid geo targets, and seed limits', async () => {
    await expect(planner.generateKeywordIdeas({})).rejects.toMatchObject({ statusCode: 400 });
    await expect(planner.generateKeywordIdeas({ url: 'not-a-url' })).rejects.toMatchObject({ statusCode: 400 });
    await expect(planner.generateKeywordIdeas({
      keywords: ['ants'],
      geoTargets: ['unknown_city'],
    })).rejects.toMatchObject({ statusCode: 400 });
    await expect(planner.generateKeywordIdeas({
      keywords: Array.from({ length: 21 }, (_, i) => `kw ${i}`),
    })).rejects.toMatchObject({ statusCode: 400 });
  });

  test('wraps GoogleAdsFailure errors cleanly as 502', async () => {
    setConfiguredEnv();
    const googleFailure = { errors: [{ message: 'Quota exceeded for KeywordPlanIdeaService' }] };
    mockGetCustomer.mockReturnValue({
      keywordPlanIdeas: {
        generateKeywordIdeas: jest.fn().mockRejectedValue(googleFailure),
      },
    });

    await expect(planner.generateKeywordIdeas({ keywords: ['rodent control'] }))
      .rejects.toMatchObject({
        statusCode: 502,
        message: expect.stringContaining('Quota exceeded for KeywordPlanIdeaService'),
      });
  });
});
