const mockState = {
  counts: {},
  sums: {},
  adClickRows: [],
  socialRows: [],
  llmRows: [],
  pushRows: [],
  failTables: new Set(),
};

function mockMakeChain(table) {
  const failIfNeeded = () => {
    if (mockState.failTables.has(table)) {
      return Promise.reject(new Error(`${table} query failed`));
    }
    return null;
  };

  const chain = {
    join: jest.fn(() => chain),
    where: jest.fn((arg) => {
      if (typeof arg === 'function') arg(chain);
      return chain;
    }),
    andWhere: jest.fn(() => chain),
    orWhere: jest.fn((arg) => {
      if (typeof arg === 'function') arg(chain);
      return chain;
    }),
    whereIn: jest.fn(() => chain),
    whereNull: jest.fn(() => chain),
    whereNotNull: jest.fn(() => chain),
    orWhereNotNull: jest.fn(() => chain),
    whereRaw: jest.fn(() => chain),
    select: jest.fn(() => chain),
    count: jest.fn(() => chain),
    sum: jest.fn(() => chain),
    groupBy: jest.fn(async () => {
      const err = failIfNeeded();
      if (err) return err;
      if (table === 'ad_performance_daily as p') return mockState.adClickRows;
      if (table === 'llm_dispatch_log') return mockState.llmRows;
      if (table === 'push_subscriptions') return mockState.pushRows;
      return [];
    }),
    first: jest.fn(async () => {
      const err = failIfNeeded();
      if (err) return err;
      if (Object.prototype.hasOwnProperty.call(mockState.sums, table)) {
        return { total: String(mockState.sums[table]) };
      }
      return { count: String(mockState.counts[table] ?? 0) };
    }),
    then(resolve, reject) {
      const err = failIfNeeded();
      if (err) return err.then(resolve, reject);
      if (table === 'social_media_posts') {
        return Promise.resolve(mockState.socialRows).then(resolve, reject);
      }
      return Promise.resolve([]).then(resolve, reject);
    },
  };
  return chain;
}

jest.mock('../models/db', () => jest.fn((table) => mockMakeChain(table)));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const { getIntegrationActivityCounts, _private } = require('../services/integration-activity');

describe('integration-activity (30-day counts & partial-failure handling)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockState.counts = {};
    mockState.sums = {};
    mockState.adClickRows = [];
    mockState.socialRows = [];
    mockState.llmRows = [];
    mockState.pushRows = [];
    mockState.failTables = new Set();
  });

  test('computes formatted 30-day activity counts and active push device counts across tracked integrations', async () => {
    mockState.counts = {
      sms_log: 1240,
      call_log: 312,
      email_messages: 845,
      emails: 418,
      payments: 214,
      bank_transactions: 186,
      meta_conversion_uploads: 94,
      lsa_leads: 37,
      google_reviews: 28,
      seo_llm_mentions: 64,
      seo_rank_history: 420,
      bid_opportunities: 14,
      mileage_log: 198,
      experiment_exposures: 310,
      service_photos: 612,
    };
    mockState.sums = { gsc_performance_daily: 1890 };
    mockState.adClickRows = [
      { platform: 'google_ads', total: '842' },
      { platform: 'facebook', total: '519' },
    ];
    mockState.socialRows = [
      { platforms_posted: [{ platform: 'facebook', success: true }, { platform: 'instagram', success: false }] },
      { platforms_posted: JSON.stringify(['facebook', 'linkedin']) },
      { platforms_posted: [{ platform: 'youtube', status: 'published' }] },
    ];
    mockState.llmRows = [
      { row_kind: 'call', provider: 'anthropic', count: '1400' },
      { row_kind: 'session_turn', provider: 'anthropic', count: '20' },
      { row_kind: 'call', provider: 'openai', count: '510' },
      { row_kind: 'call', provider: 'gemini', count: '230' },
      { row_kind: 'call', provider: 'typesafe', count: '88' },
      { row_kind: 'call', provider: 'cloudflare', count: '44' },
      { row_kind: 'chain', provider: 'anthropic', count: '9999' },
    ];
    mockState.pushRows = [
      { platform: 'ios', count: '4' },
      { platform: 'android', count: '1' },
      { platform: 'web', count: '3' },
    ];

    const out = await getIntegrationActivityCounts(new Date('2026-12-21T18:00:00.000Z'));

    expect(out.twilio).toMatchObject({ available: true, count: 1552, label: '1,240 texts · 312 calls (30d)' });
    expect(out.sendgrid).toMatchObject({ available: true, count: 845, label: '845 emails sent (30d)' });
    expect(out.gmail).toMatchObject({ available: true, count: 418, label: '418 emails synced (30d)' });
    expect(out.stripe).toMatchObject({ available: true, count: 214, label: '214 payments (30d)' });
    expect(out.plaid).toMatchObject({ available: true, count: 186, label: '186 transactions synced (30d)' });
    expect(out.google_ads).toMatchObject({ available: true, count: 842, label: '842 ad clicks (30d)' });
    expect(out.meta_ads).toMatchObject({ available: true, count: 519, label: '519 ad clicks (30d)' });
    expect(out.meta_capi).toMatchObject({ available: true, count: 94, label: '94 conversions sent (30d)' });
    expect(out.google_lsa).toMatchObject({ available: true, count: 37, label: '37 leads (30d)' });
    expect(out.google_business_profile).toMatchObject({ available: true, count: 28, label: '28 reviews synced (30d)' });
    expect(out.facebook).toMatchObject({ available: true, count: 2, label: '2 posts published (30d)' });
    expect(out.instagram).toMatchObject({ available: true, count: 0, label: '0 posts published (30d)' });
    expect(out.linkedin).toMatchObject({ available: true, count: 1, label: '1 post published (30d)' });
    expect(out.youtube).toMatchObject({ available: true, count: 1, label: '1 post published (30d)' });
    expect(out.anthropic).toMatchObject({ available: true, count: 1420, label: '1,420 AI calls (30d)' });
    expect(out.cloudflare_workers_ai).toMatchObject({ available: true, count: 44, label: '44 AI calls (30d)' });
    expect(out.perplexity).toMatchObject({ available: true, count: 64, label: '64 mention checks (30d)' });
    expect(out.google_search_console).toMatchObject({ available: true, count: 1890, label: '1,890 search clicks (30d)' });
    expect(out.dataforseo).toMatchObject({ available: true, count: 420, label: '420 rank checks (30d)' });
    expect(out.sam_gov).toMatchObject({ available: true, count: 14, label: '14 bids found (30d)' });
    expect(out.bouncie).toMatchObject({ available: true, count: 198, label: '198 trips logged (30d)' });
    expect(out.growthbook).toMatchObject({ available: true, count: 310, label: '310 experiment views (30d)' });
    expect(out.aws_s3).toMatchObject({ available: true, count: 612, label: '612 service photos (30d)' });
    expect(out.apns).toMatchObject({ available: true, count: 4, label: '4 active iOS devices', window: 'active' });
    expect(out.fcm).toMatchObject({ available: true, count: 1, label: '1 active Android device', window: 'active' });
    expect(out.web_push).toMatchObject({ available: true, count: 3, label: '3 active browsers', window: 'active' });
  });

  test('marks failed table lookups unavailable (never 0) while isolating sibling queries', async () => {
    mockState.counts = { sms_log: 55, payments: 12 };
    mockState.failTables = new Set(['call_log', 'email_messages', 'llm_dispatch_log']);

    const out = await getIntegrationActivityCounts(new Date('2026-12-21T18:00:00.000Z'));

    expect(out.twilio).toMatchObject({ available: true, count: 55, label: '55 texts (30d)' });
    expect(out.sendgrid).toEqual({ tracked: true, available: false, count: null, label: null, window: '30d' });
    expect(out.anthropic).toEqual({ tracked: true, available: false, count: null, label: null, window: '30d' });
    expect(out.stripe).toMatchObject({ available: true, count: 12, label: '12 payments (30d)' });
  });

  test('falls back to chain rows and still adds managed-agent session_turn rows when call rows are absent', () => {
    const map = _private.resolveLlmCounts([
      { row_kind: 'chain', provider: 'anthropic', count: '77' },
      { row_kind: 'session_turn', provider: 'anthropic', count: '13' },
      { row_kind: 'chain', provider: 'cloudflare', count: '9' },
    ]);
    expect(map.get('anthropic')).toBe(90);
    expect(map.get('cloudflare_workers_ai')).toBe(9);
  });
});
