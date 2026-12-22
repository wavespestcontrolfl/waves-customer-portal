const DEFAULT_GBP_PERF_ROWS = [
  { location_id: 'bradenton', count: '10' },
  { location_id: 'parrish', count: '10' },
  { location_id: 'sarasota', count: '10' },
  { location_id: 'venice', count: '10' },
];

const mockDbState = {
  jobRows: [],
  gscCount: 0,
  gscLastDate: null,
  gbpPerfRows: DEFAULT_GBP_PERF_ROWS,
  gmailRow: null,
  perplexityLastRunAt: null,
};

const mockPlaidStatus = {
  configured: false,
  tokenKey: false,
  items: [],
};

jest.mock('../models/db', () => jest.fn((table) => {
  if (table === 'job_health') {
    return { whereIn: jest.fn(async () => mockDbState.jobRows) };
  }
  if (table === 'gsc_performance_daily') {
    return {
      count: jest.fn(async () => [{ count: String(mockDbState.gscCount) }]),
      max: jest.fn(() => ({ first: jest.fn(async () => ({ max: mockDbState.gscLastDate })) })),
    };
  }
  if (table === 'gbp_performance_daily') {
    return {
      select: jest.fn(() => ({
        count: jest.fn(() => ({
          groupBy: jest.fn(async () => mockDbState.gbpPerfRows),
        })),
      })),
    };
  }
  if (table === 'email_sync_state') {
    return { first: jest.fn(async () => mockDbState.gmailRow) };
  }
  if (table === 'seo_llm_mentions') {
    return {
      where: jest.fn(() => ({
        max: jest.fn(() => ({
          first: jest.fn(async () => ({ max: mockDbState.perplexityLastRunAt })),
        })),
      })),
    };
  }
  return { first: jest.fn(async () => null) };
}));

jest.mock('../services/plaid-sync', () => ({
  getStatus: jest.fn(async () => ({ ...mockPlaidStatus })),
}));

jest.mock('../services/token-health', () => ({
  getAll: jest.fn(),
}));

const mockActivityCounts = jest.fn(async () => ({}));
jest.mock('../services/integration-activity', () => ({
  getIntegrationActivityCounts: (...args) => mockActivityCounts(...args),
}));

const tokenHealth = require('../services/token-health');
const { getEnvPresence, getIntegrationHealth } = require('../services/integration-health');
const { getIntegrationEnvKeys } = require('../config/integration-registry');

describe('integration health', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env = { ...originalEnv };
    for (const key of getIntegrationEnvKeys()) delete process.env[key];
    delete process.env.GATE_YOUTUBE_AUTO_POST;
    mockDbState.jobRows = [];
    mockDbState.gscCount = 0;
    mockDbState.gscLastDate = null;
    mockDbState.gbpPerfRows = DEFAULT_GBP_PERF_ROWS;
    mockDbState.gmailRow = null;
    mockDbState.perplexityLastRunAt = null;
    mockPlaidStatus.configured = false;
    mockPlaidStatus.tokenKey = false;
    mockPlaidStatus.items = [];
    mockActivityCounts.mockResolvedValue({});
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  test('env presence is derived from the registry and exposes booleans only', () => {
    const present = getEnvPresence({
      SENDGRID_API_KEY: 'secret-value',
      TWILIO_AUTH_TOKEN: '',
    });

    expect(present).toHaveProperty('SENDGRID_API_KEY', true);
    expect(present).toHaveProperty('TWILIO_AUTH_TOKEN', false);
    expect(Object.values(present).every((value) => typeof value === 'boolean')).toBe(true);
    expect(Object.keys(present)).toEqual(expect.arrayContaining(getIntegrationEnvKeys()));
  });

  test('SendGrid is degraded when API key is healthy but FROM_EMAIL is missing', async () => {
    process.env.SENDGRID_API_KEY = 'set';
    tokenHealth.getAll.mockResolvedValue([
      { platform: 'sendgrid', status: 'healthy', last_verified_at: '2026-05-25T12:00:00.000Z' },
    ]);

    const result = await getIntegrationHealth();
    const sendgrid = result.integrations.find((integration) => integration.id === 'sendgrid');

    expect(sendgrid.health.status).toBe('degraded');
    expect(sendgrid.health.reason).toContain('SENDGRID_FROM_EMAIL');
    expect(sendgrid.env.find((row) => row.key === 'SENDGRID_API_KEY')).toMatchObject({
      present: true,
      required: true,
    });
  });

  test('GBP aggregates child credential checks as a fraction', async () => {
    tokenHealth.getAll.mockResolvedValue([
      { platform: 'gbp_lwr', status: 'healthy', last_verified_at: '2026-05-25T12:00:00.000Z' },
      { platform: 'gbp_parrish', status: 'expired', last_verified_at: '2026-05-25T12:00:00.000Z' },
      { platform: 'gbp_sarasota', status: 'not_configured', last_verified_at: '2026-05-25T12:00:00.000Z' },
      { platform: 'gbp_venice', status: 'not_configured', last_verified_at: '2026-05-25T12:00:00.000Z' },
    ]);

    const result = await getIntegrationHealth();
    const gbp = result.integrations.find((integration) => integration.id === 'google_business_profile');

    expect(gbp.health.status).toBe('degraded');
    expect(gbp.health.label).toBe('Degraded · 1/4');
    expect(gbp.health.lastCheckedAt).toBe('2026-05-25T12:00:00.000Z');
    expect(gbp.health.children).toHaveLength(4);
  });

  test('GBP is degraded when stale healthy checks exist but required env vars are missing', async () => {
    tokenHealth.getAll.mockResolvedValue([
      { platform: 'gbp_lwr', status: 'healthy', last_verified_at: '2026-05-25T12:00:00.000Z' },
      { platform: 'gbp_parrish', status: 'healthy', last_verified_at: '2026-05-25T12:00:00.000Z' },
      { platform: 'gbp_sarasota', status: 'healthy', last_verified_at: '2026-05-25T12:00:00.000Z' },
      { platform: 'gbp_venice', status: 'healthy', last_verified_at: '2026-05-25T12:00:00.000Z' },
    ]);

    const result = await getIntegrationHealth();
    const gbp = result.integrations.find((integration) => integration.id === 'google_business_profile');

    expect(gbp.health.status).toBe('degraded');
    expect(gbp.health.label).toBe('Degraded · 4/4');
    expect(gbp.health.reason).toContain('Missing required config');
  });

  test('expiring-soon token status maps to expiring_soon with Expiring soon label instead of unknown', async () => {
    process.env.SENDGRID_API_KEY = 'set';
    process.env.SENDGRID_FROM_EMAIL = 'test@example.com';
    tokenHealth.getAll.mockResolvedValue([
      { platform: 'sendgrid', status: 'expiring-soon', last_verified_at: '2026-05-25T12:00:00.000Z' },
      { platform: 'gbp_lwr', status: 'expiring-soon', last_verified_at: '2026-05-25T12:00:00.000Z' },
    ]);

    const result = await getIntegrationHealth();
    const sendgrid = result.integrations.find((integration) => integration.id === 'sendgrid');
    expect(sendgrid.health.status).toBe('expiring_soon');
    expect(sendgrid.health.label).toBe('Expiring soon');
    expect(sendgrid.health.reason).toContain('expiring soon');

    const gbp = result.integrations.find((integration) => integration.id === 'google_business_profile');
    const lwr = gbp.health.children.find((c) => c.id === 'gbp_lwr');
    expect(lwr.status).toBe('expiring_soon');
    expect(lwr.statusLabel).toBe('Expiring soon');
    expect(gbp.health.status).toBe('expiring_soon');
  });

  test('Beehiiv is not included in the admin integration registry', async () => {
    tokenHealth.getAll.mockResolvedValue([]);

    const result = await getIntegrationHealth();
    const beehiiv = result.integrations.find((integration) => integration.id === 'beehiiv');

    expect(beehiiv).toBeUndefined();
    expect(getIntegrationEnvKeys()).not.toEqual(expect.arrayContaining(['BEEHIIV_API_KEY', 'BEEHIIV_PUB_ID']));
  });

  test('Google Ads and Local Services Ads compose last-sync status from job_health and respect LSA off', async () => {
    process.env.GOOGLE_ADS_DEVELOPER_TOKEN = 'dev';
    process.env.GOOGLE_ADS_CLIENT_ID = 'cid';
    process.env.GOOGLE_ADS_CLIENT_SECRET = 'sec';
    process.env.GOOGLE_ADS_REFRESH_TOKEN = 'ref';
    process.env.GOOGLE_ADS_CUSTOMER_ID = '1234567890';
    process.env.GOOGLE_LSA_CUSTOMER_ID = 'off';
    const twoHoursAgo = new Date(Date.now() - 2 * 3600_000).toISOString();
    mockDbState.jobRows = [
      { job_name: 'google-ads-sync', last_status: 'success', last_success_at: twoHoursAgo, consecutive_failures: 0, last_error: null },
    ];
    tokenHealth.getAll.mockResolvedValue([]);

    const result = await getIntegrationHealth();
    const gAds = result.integrations.find((i) => i.id === 'google_ads');
    const lsa = result.integrations.find((i) => i.id === 'google_lsa');

    expect(gAds.health.status).toBe('connected');
    expect(gAds.health.checkMode).toBe('sync');
    expect(lsa.health.status).toBe('not_configured');
  });

  test('Local Services Ads surfaces failed sync and never claims a live key probe', async () => {
    process.env.GOOGLE_ADS_DEVELOPER_TOKEN = 'dev';
    process.env.GOOGLE_ADS_CLIENT_ID = 'cid';
    process.env.GOOGLE_ADS_CLIENT_SECRET = 'sec';
    process.env.GOOGLE_ADS_REFRESH_TOKEN = 'ref';
    process.env.GOOGLE_LSA_CUSTOMER_ID = '9998887777';
    mockDbState.jobRows = [
      { job_name: 'google-lsa-sync', last_status: 'failed', last_success_at: null, consecutive_failures: 2, last_error: 'invalid_grant' },
    ];
    tokenHealth.getAll.mockResolvedValue([]);

    const result = await getIntegrationHealth();
    const lsa = result.integrations.find((i) => i.id === 'google_lsa');

    expect(lsa.health.status).toBe('error');
    expect(lsa.health.reason).toContain('invalid_grant');
    expect(lsa.health.checkMode).toBe('sync');
  });

  test('Bank feed (Plaid), Search Console, Gmail, YouTube, and GitHub compose read-only health', async () => {
    process.env.GOOGLE_SERVICE_ACCOUNT_JSON = '{}';
    process.env.GMAIL_CLIENT_ID = 'gid';
    process.env.GMAIL_CLIENT_SECRET = 'gsec';
    process.env.GMAIL_REDIRECT_URI = 'https://portal.wavespestcontrol.com/api/admin/email/oauth/callback';
    process.env.YOUTUBE_REFRESH_TOKEN = 'yt-ref';
    process.env.GATE_YOUTUBE_AUTO_POST = 'true';
    process.env.GITHUB_TOKEN = 'ghp_test';
    mockPlaidStatus.configured = true;
    mockPlaidStatus.tokenKey = true;
    mockPlaidStatus.items = [
      { id: 1, institutionName: 'Mercury', status: 'active', tokenReadable: true, lastSyncedAt: new Date().toISOString(), lastError: null },
    ];
    mockDbState.gscCount = 42;
    mockDbState.gscLastDate = new Date().toISOString().slice(0, 10);
    mockDbState.gmailRow = { refresh_token: 'rt', last_sync_at: new Date().toISOString(), errors: null };
    tokenHealth.getAll.mockResolvedValue([
      { platform: 'github', status: 'healthy', last_verified_at: '2026-12-21T12:00:00.000Z' },
    ]);

    const result = await getIntegrationHealth();
    const byId = Object.fromEntries(result.integrations.map((i) => [i.id, i]));

    expect(byId.plaid.health.status).toBe('connected');
    expect(byId.plaid.health.children).toHaveLength(1);
    expect(byId.google_search_console.health.status).toBe('connected');
    expect(byId.gmail.health.status).toBe('connected');
    expect(byId.youtube.health.status).toBe('connected');
    expect(byId.youtube.gates).toEqual([{ key: 'youtubeAutoPost', label: 'YouTube auto-post', enabled: true }]);
    expect(byId.github.health.status).toBe('connected');
  });

  test('Meta Ads surfaces failed or stale ingestion jobs even when token health is healthy', async () => {
    process.env.META_ADS_ACCESS_TOKEN = 'tok';
    process.env.META_ADS_ACCOUNT_ID = 'act_1';
    const staleIso = new Date(Date.now() - 48 * 3600_000).toISOString();
    tokenHealth.getAll.mockResolvedValue([
      { platform: 'meta_ads', status: 'healthy', last_verified_at: new Date().toISOString() },
    ]);
    mockDbState.jobRows = [
      { job_name: 'meta-ads-campaigns', last_status: 'success', last_success_at: new Date().toISOString(), consecutive_failures: 0, last_error: null },
      { job_name: 'meta-ads-performance', last_status: 'failed', last_success_at: staleIso, consecutive_failures: 2, last_error: 'Rate limit reached' },
    ];

    const result = await getIntegrationHealth();
    const metaAds = result.integrations.find((i) => i.id === 'meta_ads');

    expect(metaAds.health.status).toBe('error');
    expect(metaAds.health.reason).toContain('Rate limit reached');
  });

  test('SendGrid degrades when SENDGRID_WEBHOOK_PUBLIC_KEY is missing and GBP degrades when a connected office has 0 performance rows', async () => {
    process.env.SENDGRID_API_KEY = 'set';
    process.env.SENDGRID_FROM_EMAIL = 'contact@wavespestcontrol.com';
    for (const loc of ['LWR', 'PARRISH', 'SARASOTA', 'VENICE']) {
      process.env[`GBP_CLIENT_ID_${loc}`] = 'cid';
      process.env[`GBP_CLIENT_SECRET_${loc}`] = 'sec';
    }
    mockDbState.gbpPerfRows = [
      { location_id: 'bradenton', count: '12' },
      { location_id: 'sarasota', count: '8' },
      { location_id: 'venice', count: '5' },
    ];
    tokenHealth.getAll.mockResolvedValue([
      { platform: 'sendgrid', status: 'healthy', last_verified_at: '2026-12-21T12:00:00.000Z' },
      { platform: 'gbp_lwr', status: 'healthy', last_verified_at: '2026-12-21T12:00:00.000Z' },
      { platform: 'gbp_parrish', status: 'healthy', last_verified_at: '2026-12-21T12:00:00.000Z' },
      { platform: 'gbp_sarasota', status: 'healthy', last_verified_at: '2026-12-21T12:00:00.000Z' },
      { platform: 'gbp_venice', status: 'healthy', last_verified_at: '2026-12-21T12:00:00.000Z' },
    ]);

    const result = await getIntegrationHealth();
    const sendgrid = result.integrations.find((i) => i.id === 'sendgrid');
    const gbp = result.integrations.find((i) => i.id === 'google_business_profile');

    expect(sendgrid.health.status).toBe('degraded');
    expect(sendgrid.health.reason).toContain('SENDGRID_WEBHOOK_PUBLIC_KEY');
    expect(gbp.health.status).toBe('degraded');
    expect(gbp.health.children.find((c) => c.id === 'gbp_parrish')).toMatchObject({
      status: 'degraded',
      reason: 'No GBP performance rows synced yet.',
    });
  });

  test('Step 2B active services compose Railway, Apple Wallet expiry, SAM.gov job sync, and Perplexity mention history', async () => {
    process.env.RAILWAY_TOKEN = 'proj-tok';
    process.env.PASS_SIGNER_CERT_B64 = 'cert';
    process.env.PASS_SIGNER_KEY_B64 = 'key';
    process.env.PASS_WWDR_CERT_B64 = 'wwdr';
    process.env.SAM_GOV_API_KEY = 'sam-key';
    process.env.PERPLEXITY_API_KEY = 'pplx-key';
    const twoHoursAgo = new Date(Date.now() - 2 * 3600_000).toISOString();
    const certExpiry = '2027-01-05T05:00:00.000Z';
    mockDbState.jobRows = [
      { job_name: 'bid-desk-sam', last_status: 'success', last_success_at: twoHoursAgo, consecutive_failures: 0, last_error: null },
    ];
    mockDbState.perplexityLastRunAt = twoHoursAgo;
    tokenHealth.getAll.mockResolvedValue([
      { platform: 'railway', status: 'healthy', last_verified_at: twoHoursAgo },
      { platform: 'apple_wallet', status: 'expiring-soon', last_verified_at: twoHoursAgo, expires_at: certExpiry, last_error: 'Apple Wallet Pass certificate expires in 15 days.' },
    ]);

    const result = await getIntegrationHealth();
    const byId = Object.fromEntries(result.integrations.map((i) => [i.id, i]));

    expect(byId.railway.health.status).toBe('connected');
    expect(byId.apple_wallet.health.status).toBe('expiring_soon');
    expect(byId.apple_wallet.health.expiresAt).toBe(certExpiry);
    expect(byId.sam_gov.health.status).toBe('connected');
    expect(byId.sam_gov.health.checkMode).toBe('sync');
    expect(byId.perplexity.health.status).toBe('connected');
    expect(byId.perplexity.health.checkMode).toBe('sync');
  });

  test('attaches Step 3 activity payloads to tracked cards and null to untracked cards', async () => {
    tokenHealth.getAll.mockResolvedValue([]);
    mockActivityCounts.mockResolvedValue({
      twilio: { tracked: true, available: true, count: 120, label: '100 texts · 20 calls (30d)', window: '30d' },
      sendgrid: { tracked: true, available: false, count: null, label: null, window: '30d' },
    });

    const result = await getIntegrationHealth();
    const byId = Object.fromEntries(result.integrations.map((i) => [i.id, i]));

    expect(byId.twilio.activity).toMatchObject({ tracked: true, available: true, label: '100 texts · 20 calls (30d)' });
    expect(byId.sendgrid.activity).toMatchObject({ tracked: true, available: false, count: null, label: null });
    expect(byId.railway.activity).toBeNull();
  });

  test('Perplexity reads Paused, not degraded, when the owner turned the mention checks off', async () => {
    const lastRun = new Date(Date.now() - 35 * 86_400_000).toISOString();
    mockDbState.perplexityLastRunAt = lastRun;
    process.env.PERPLEXITY_API_KEY = 'pplx-key';
    tokenHealth.getAll.mockResolvedValue([]);
    const perplexityHealth = async () => (await getIntegrationHealth()).integrations.find((i) => i.id === 'perplexity').health;

    process.env.LLM_MENTIONS_MAX_PROBES = '0';
    expect(await perplexityHealth()).toMatchObject({
      status: 'unknown', reason: 'Paused: the daily AI mention checks are turned off.', lastCheckedAt: lastRun,
    });

    delete process.env.LLM_MENTIONS_MAX_PROBES;
    expect((await perplexityHealth()).status).toBe('degraded');
  });
});
