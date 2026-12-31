const crypto = require('crypto');

const mockDbFirst = jest.fn(async () => null);
jest.mock('../models/db', () => jest.fn(() => ({ first: mockDbFirst })));

const mockS3Send = jest.fn();
const mockS3Destroy = jest.fn();
jest.mock('@aws-sdk/client-s3', () => ({
  S3Client: jest.fn(() => ({ send: mockS3Send, destroy: mockS3Destroy })),
  HeadBucketCommand: jest.fn((input) => ({ input })),
}));

const mockGetAccessToken = jest.fn();
const mockGoogleAuth = jest.fn(() => ({
  getClient: jest.fn(async () => ({ getAccessToken: mockGetAccessToken })),
}));
jest.mock('googleapis', () => ({
  google: {
    auth: {
      GoogleAuth: mockGoogleAuth,
    },
  },
}));

const mockSmtpVerify = jest.fn();
const mockSmtpClose = jest.fn();
const mockCreateTransport = jest.fn(() => ({ verify: mockSmtpVerify, close: mockSmtpClose }));
jest.mock('nodemailer', () => ({
  createTransport: mockCreateTransport,
}));

const { OPS_PLATFORMS, checkOpsPlatform, checkAllOps, workingUntil } = require('../services/token-health-ops');

function okJson(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  };
}

const OPS_ENV_KEYS = [
  'RAILWAY_TOKEN', 'RAILWAY_API_TOKEN', 'RAILWAY_GRAPHQL_URL',
  'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'S3_BUCKET', 'AWS_REGION',
  'SENTRY_API_TOKEN', 'SENTRY_ORG', 'SENTRY_API_BASE',
  'GROWTHBOOK_API_KEY', 'GROWTHBOOK_API_BASE',
  'VITE_POSTHOG_KEY',
  'TURNSTILE_SECRET_KEY',
  'CF_ACCOUNT_ID', 'CF_BROWSER_RENDERING_TOKEN',
  'APNS_KEY', 'APNS_KEY_ID', 'APNS_TEAM_ID',
  'PASS_SIGNER_CERT_B64', 'PASS_SIGNER_KEY_B64', 'PASS_WWDR_CERT_B64',
  'FCM_SERVICE_ACCOUNT',
  'VAPID_PUBLIC_KEY', 'VAPID_PRIVATE_KEY', 'VAPID_SUBJECT',
  'ASC_KEY_ID', 'ASC_ISSUER_ID', 'ASC_PRIVATE_KEY', 'ASC_APP_ID', 'ASC_API_BASE',
  'PLAY_SERVICE_ACCOUNT_JSON',
  'GOOGLE_STAFF_SIGNIN_CLIENT_ID', 'GOOGLE_STAFF_SIGNIN_CLIENT_SECRET',
  'POSTMASTER_REFRESH_TOKEN', 'GMAIL_CLIENT_ID', 'GMAIL_CLIENT_SECRET',
  'GOOGLE_SMTP_PASSWORD',
  'OPEN_METEO_API_KEY',
  'INDEXNOW_KEY', 'INDEXNOW_HOST',
  'APIFY_API_TOKEN', 'STICKERMULE_API_KEY', 'ZERNIO_API_KEY', 'GA4_PROPERTY_ID', 'GOOGLE_SERVICE_ACCOUNT_JSON',
  'MERCURY_API_TOKEN', 'MERCURY_ACCOUNT_ID', 'MERCURY_API_BASE',
];

describe('token-health-ops ($0 active integration checks)', () => {
  const originalEnv = process.env;
  const originalFetch = global.fetch;
  const upsert = jest.fn(async () => {});
  let ecPrivateKeyPem;

  beforeAll(() => {
    const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    ecPrivateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' });
  });

  beforeEach(() => {
    jest.clearAllMocks();
    mockDbFirst.mockResolvedValue(null);
    process.env = { ...originalEnv };
    for (const key of OPS_ENV_KEYS) delete process.env[key];
    global.fetch = jest.fn();
  });

  afterAll(() => {
    process.env = originalEnv;
    global.fetch = originalFetch;
  });

  test('exports all 23 active ops platforms and returns not_configured when unset', async () => {
    expect(OPS_PLATFORMS).toHaveLength(23);
    const results = await checkAllOps(upsert);
    expect(results).toHaveLength(23);
    expect(results.every((r) => r.status === 'not_configured')).toBe(true);
    expect(global.fetch).not.toHaveBeenCalled();
    expect(upsert).toHaveBeenCalledTimes(23);
  });

  test.each([
    ['apify', 'APIFY_API_TOKEN', 'https://api.apify.com/v2/users/me/limits'],
    ['sticker_mule', 'STICKERMULE_API_KEY', 'https://www.stickermule.com/api/orders?limit=1'],
    ['zernio', 'ZERNIO_API_KEY', 'https://api.zernio.com/v2/accounts'],
  ])('%s: one free read with its key; a refused key is expired, an outage is an error', async (platform, envVarName, url) => {
    process.env[envVarName] = 'synthetic';
    global.fetch.mockResolvedValueOnce(okJson({})).mockResolvedValueOnce(okJson({}, 401)).mockResolvedValueOnce(okJson({}, 503));
    expect((await checkOpsPlatform(platform, upsert)).status).toBe('healthy');
    expect((await checkOpsPlatform(platform, upsert)).status).toBe('expired');
    expect((await checkOpsPlatform(platform, upsert)).status).toBe('error');
    for (const [asked, options] of global.fetch.mock.calls) {
      expect(asked).toBe(url);
      expect(options.method || 'GET').toBe('GET');
      expect(options.headers.Authorization).toBe('Bearer synthetic');
    }
  });

  test('Google Analytics asks for the property itself, so lost access to it fails', async () => {
    process.env.GA4_PROPERTY_ID = '123';
    process.env.GOOGLE_SERVICE_ACCOUNT_JSON = JSON.stringify({ client_email: 'a@example.com', private_key: 'k' });
    mockGetAccessToken.mockResolvedValue({ token: 'ga-tok' });
    global.fetch.mockResolvedValueOnce(okJson({})).mockResolvedValueOnce(okJson({}, 403));
    expect((await checkOpsPlatform('google_analytics', upsert)).status).toBe('healthy');
    expect(global.fetch.mock.calls[0][0]).toBe('https://analyticsdata.googleapis.com/v1beta/properties/123/metadata');
    expect((await checkOpsPlatform('google_analytics', upsert)).status).toBe('expired');
  });

  test('Mercury reads the account and never sends', async () => {
    Object.assign(process.env, { MERCURY_API_TOKEN: 'synthetic', MERCURY_ACCOUNT_ID: 'acct' });
    global.fetch.mockResolvedValueOnce(okJson({ availableBalance: 5 })).mockResolvedValueOnce(okJson({}, 401));
    const ok = await checkOpsPlatform('mercury', upsert);
    expect(ok.status).toBe('healthy');
    expect(JSON.stringify(upsert.mock.calls)).not.toMatch(/availableBalance|500/);
    expect((await checkOpsPlatform('mercury', upsert)).status).toBe('expired');
    expect(global.fetch.mock.calls.every(([, options]) => options.method === 'GET')).toBe(true);
  });

  test('a working key is expiring soon in its last 14 days, and its text does not change from day to day', () => {
    const inDays = (n) => new Date(Date.now() + n * 86_400_000);
    expect(workingUntil(null).status).toBe('healthy');
    expect(workingUntil(inDays(15)).status).toBe('healthy');
    expect(workingUntil(inDays(13)).status).toBe('expiring-soon');
    expect(workingUntil('2020-02-24T17:00:00Z').lastError).toBe('Expires Feb 24, 2020. Renew it before then.');
  });

  test('Railway supports Project-Access-Token and Bearer token and flags GraphQL auth errors as expired', async () => {
    process.env.RAILWAY_TOKEN = 'proj-tok';
    global.fetch.mockResolvedValueOnce(okJson({ data: { projectToken: { projectId: 'p1', environmentId: 'e1' } } }));
    const res1 = await checkOpsPlatform('railway', upsert);
    expect(res1.status).toBe('healthy');
    expect(global.fetch.mock.calls[0][1].headers['Project-Access-Token']).toBe('proj-tok');

    delete process.env.RAILWAY_TOKEN;
    process.env.RAILWAY_API_TOKEN = 'user-tok';
    global.fetch.mockResolvedValueOnce(okJson({ errors: [{ message: 'Not Authorized' }] }));
    const res2 = await checkOpsPlatform('railway', upsert);
    expect(res2.status).toBe('expired');
    expect(global.fetch.mock.calls[1][1].headers.Authorization).toBe('Bearer user-tok');
    expect(upsert).toHaveBeenLastCalledWith(expect.objectContaining({ envVarName: 'RAILWAY_API_TOKEN', status: 'expired' }));
  });

  test('AWS S3 runs HeadBucketCommand, destroys client, and maps 403 to expired', async () => {
    process.env.AWS_ACCESS_KEY_ID = 'AKIA_TEST';
    process.env.AWS_SECRET_ACCESS_KEY = 'secret-val';
    process.env.S3_BUCKET = 'waves-bucket';

    mockS3Send.mockResolvedValueOnce({});
    const ok = await checkOpsPlatform('aws_s3', upsert);
    expect(ok.status).toBe('healthy');
    expect(mockS3Destroy).toHaveBeenCalledTimes(1);

    mockS3Send.mockRejectedValueOnce(Object.assign(new Error('Forbidden'), { $metadata: { httpStatusCode: 403 } }));
    const denied = await checkOpsPlatform('aws_s3', upsert);
    expect(denied.status).toBe('expired');
    expect(mockS3Destroy).toHaveBeenCalledTimes(2);
  });

  test('Sentry, GrowthBook, PostHog, and Cloudflare Browser verify read-only HTTP responses', async () => {
    process.env.SENTRY_API_TOKEN = 'sntry-tok';
    process.env.GROWTHBOOK_API_KEY = 'gb-key';
    process.env.VITE_POSTHOG_KEY = 'phc_key';
    process.env.CF_ACCOUNT_ID = 'acct-1';
    process.env.CF_BROWSER_RENDERING_TOKEN = 'cf-tok';

    global.fetch
      .mockResolvedValueOnce(okJson({ slug: 'waves' }))
      .mockResolvedValueOnce(okJson({ features: [] }))
      .mockResolvedValueOnce(okJson({ featureFlags: {} }))
      .mockResolvedValueOnce(okJson({ success: true, result: { status: 'active' } }));

    expect((await checkOpsPlatform('sentry', upsert)).status).toBe('healthy');
    expect((await checkOpsPlatform('growthbook', upsert)).status).toBe('healthy');
    expect((await checkOpsPlatform('posthog', upsert)).status).toBe('healthy');
    expect((await checkOpsPlatform('cloudflare_browser', upsert)).status).toBe('healthy');

    global.fetch.mockResolvedValueOnce(okJson({ detail: 'Invalid token' }, 401));
    expect((await checkOpsPlatform('sentry', upsert)).status).toBe('expired');
  });

  describe('Cloudflare Browser asks the account address, then the user address', () => {
    const ACCOUNT_URL = 'https://api.cloudflare.com/client/v4/accounts/acct%2F1/tokens/verify';
    const USER_URL = 'https://api.cloudflare.com/client/v4/user/tokens/verify';
    const active = () => okJson({ success: true, result: { status: 'active' } });
    const refused = (status = 401) => okJson({ success: false, errors: [{ code: 1000, message: 'Invalid API Token' }] }, status);
    const calledUrls = () => global.fetch.mock.calls.map(([url]) => url);

    beforeEach(() => {
      process.env.CF_ACCOUNT_ID = 'acct/1';
      process.env.CF_BROWSER_RENDERING_TOKEN = 'cf-tok';
    });

    test('a company key passes on the account address alone', async () => {
      global.fetch.mockImplementation(async (url) => (url === ACCOUNT_URL ? active() : refused()));
      expect((await checkOpsPlatform('cloudflare_browser', upsert)).status).toBe('healthy');
      expect(calledUrls()).toEqual([ACCOUNT_URL]);
    });

    test('a personal key passes on the user address', async () => {
      global.fetch.mockImplementation(async (url) => (url === USER_URL ? active() : refused()));
      expect((await checkOpsPlatform('cloudflare_browser', upsert)).status).toBe('healthy');
      expect(calledUrls()).toEqual([ACCOUNT_URL, USER_URL]);
    });

    test('expired only when both addresses refuse the key', async () => {
      global.fetch.mockResolvedValueOnce(refused(401)).mockResolvedValueOnce(refused(403));
      expect(await checkOpsPlatform('cloudflare_browser', upsert)).toMatchObject({ status: 'expired', lastError: 'Invalid API Token' });
    });

    test('an outage on either address is error, not expired', async () => {
      global.fetch.mockResolvedValueOnce(okJson({}, 503)).mockResolvedValueOnce(refused());
      expect(await checkOpsPlatform('cloudflare_browser', upsert)).toMatchObject({ status: 'error', lastError: 'HTTP 503' });

      global.fetch.mockResolvedValueOnce(refused()).mockRejectedValueOnce(new Error('The operation was aborted due to timeout'));
      expect(await checkOpsPlatform('cloudflare_browser', upsert)).toMatchObject({ status: 'error', lastError: 'The operation was aborted due to timeout' });
    });
  });

  test('Cloudflare Turnstile checks every configured widget secret and catches a bad second widget', async () => {
    process.env.TURNSTILE_SECRET_KEY = JSON.stringify([
      { hostname: 'wavespestcontrol.com', secret: 'ts-secret-1' },
      { hostname: 'spoke.example.com', secret: 'ts-secret-2' },
    ]);
    global.fetch
      .mockResolvedValueOnce(okJson({ success: false, 'error-codes': ['invalid-input-response'] }))
      .mockResolvedValueOnce(okJson({ success: false, 'error-codes': ['invalid-input-response'] }));
    expect((await checkOpsPlatform('cloudflare_turnstile', upsert)).status).toBe('healthy');
    expect(global.fetch).toHaveBeenCalledTimes(2);

    global.fetch
      .mockResolvedValueOnce(okJson({ success: false, 'error-codes': ['invalid-input-response'] }))
      .mockResolvedValueOnce(okJson({ success: false, 'error-codes': ['invalid-input-secret'] }));
    expect((await checkOpsPlatform('cloudflare_turnstile', upsert)).status).toBe('expired');

    global.fetch
      .mockResolvedValueOnce(okJson({ success: false, 'error-codes': ['internal-error'] }))
      .mockResolvedValueOnce(okJson({ success: false, 'error-codes': ['invalid-input-response'] }));
    const svcErr = await checkOpsPlatform('cloudflare_turnstile', upsert);
    expect(svcErr.status).toBe('error');
    expect(svcErr.lastError).toContain('internal-error');
  });

  test('APNS and Web Push validate keys locally with exact VAPID byte/base64url/subject checks', async () => {
    process.env.APNS_KEY = ecPrivateKeyPem;
    process.env.APNS_KEY_ID = 'KEY123';
    process.env.APNS_TEAM_ID = 'TEAM123';
    expect((await checkOpsPlatform('apns', upsert)).status).toBe('healthy');

    process.env.APNS_KEY = 'not-a-pem-key';
    expect((await checkOpsPlatform('apns', upsert)).status).toBe('error');

    process.env.VAPID_PUBLIC_KEY = Buffer.alloc(65, 1).toString('base64url');
    process.env.VAPID_PRIVATE_KEY = Buffer.alloc(32, 2).toString('base64url');
    expect((await checkOpsPlatform('web_push', upsert)).status).toBe('healthy');

    // 64-byte public key (1 byte short) must fail just like web-push.setVapidDetails().
    process.env.VAPID_PUBLIC_KEY = Buffer.alloc(64, 1).toString('base64url');
    expect((await checkOpsPlatform('web_push', upsert)).status).toBe('error');

    // Standard base64 with padding ('=') must fail URL-safe base64 validation.
    process.env.VAPID_PUBLIC_KEY = `${Buffer.alloc(65, 1).toString('base64url')}=`;
    expect((await checkOpsPlatform('web_push', upsert)).status).toBe('error');
    expect(global.fetch).not.toHaveBeenCalled();
  });

  test('Apple Wallet inspects both signer and WWDR cert expiry and surfaces the earliest date', async () => {
    process.env.PASS_SIGNER_CERT_B64 = Buffer.from('signer-cert').toString('base64');
    process.env.PASS_WWDR_CERT_B64 = Buffer.from('wwdr-cert').toString('base64');
    process.env.PASS_SIGNER_KEY_B64 = Buffer.from(ecPrivateKeyPem).toString('base64');

    let signerValidTo = new Date(Date.now() + 90 * 86_400_000).toUTCString();
    let wwdrValidTo = new Date(Date.now() + 180 * 86_400_000).toUTCString();
    const x509Spy = jest.spyOn(crypto, 'X509Certificate').mockImplementation((buf) => ({
      validTo: buf.toString('utf8') === 'wwdr-cert' ? wwdrValidTo : signerValidTo,
    }));
    try {
      const ok = await checkOpsPlatform('apple_wallet', upsert);
      expect(ok.status).toBe('healthy');
      expect(ok.expiresAt).toBeInstanceOf(Date);

      signerValidTo = new Date(Date.now() + 12 * 86_400_000).toUTCString();
      const warn = await checkOpsPlatform('apple_wallet', upsert);
      expect(warn.status).toBe('expiring-soon');
      expect(warn.lastError).toMatch(/signing certificate expires [A-Z][a-z]{2} \d{1,2}, \d{4}\./);

      signerValidTo = new Date(Date.now() + 120 * 86_400_000).toUTCString();
      wwdrValidTo = new Date(Date.now() + 9 * 86_400_000).toUTCString();
      const wwdrWarn = await checkOpsPlatform('apple_wallet', upsert);
      expect(wwdrWarn.status).toBe('expiring-soon');
      expect(wwdrWarn.lastError).toMatch(/WWDR certificate expires [A-Z][a-z]{2} \d{1,2}, \d{4}\./);

      wwdrValidTo = new Date(Date.now() - 2 * 86_400_000).toUTCString();
      const exp = await checkOpsPlatform('apple_wallet', upsert);
      expect(exp.status).toBe('expired');
      expect(exp.lastError).toMatch(/WWDR certificate is expired/);
    } finally {
      x509Spy.mockRestore();
    }
  });

  test('FCM and Google Play normalize escaped newlines and exchange OAuth tokens with bounded transport timeout', async () => {
    const escapedPem = ecPrivateKeyPem.replace(/\n/g, '\\n');
    const sa = JSON.stringify({ project_id: 'waves-prod', client_email: 'svc@waves.iam.gserviceaccount.com', private_key: escapedPem });
    process.env.FCM_SERVICE_ACCOUNT = sa;
    process.env.PLAY_SERVICE_ACCOUNT_JSON = sa;

    mockGetAccessToken.mockResolvedValueOnce({ token: 'ya29.fcm' });
    expect((await checkOpsPlatform('fcm', upsert)).status).toBe('healthy');
    expect(mockGoogleAuth).toHaveBeenCalledWith(expect.objectContaining({
      credentials: expect.objectContaining({ private_key: ecPrivateKeyPem }),
      clientOptions: { transporterOptions: { timeout: 8000 } },
    }));

    mockGetAccessToken.mockRejectedValueOnce(new Error('invalid_grant: key revoked'));
    expect((await checkOpsPlatform('google_play', upsert)).status).toBe('expired');
  });

  test('App Store Connect signs ES256 JWT and checks app endpoint', async () => {
    process.env.ASC_KEY_ID = 'ASCKEY';
    process.env.ASC_ISSUER_ID = '00000000-0000-0000-0000-000000000000';
    process.env.ASC_PRIVATE_KEY = ecPrivateKeyPem;

    global.fetch.mockResolvedValueOnce(okJson({ data: { id: '6782775654' } }));
    const ok = await checkOpsPlatform('app_store_connect', upsert);
    expect(ok.status).toBe('healthy');
    expect(global.fetch.mock.calls[0][1].headers.Authorization).toMatch(/^Bearer /);
  });

  test('Google Staff Sign-In, Google Postmaster, Google SMTP, Open-Meteo, and IndexNow validate cleanly and redact secrets', async () => {
    process.env.GOOGLE_STAFF_SIGNIN_CLIENT_ID = '12345.apps.googleusercontent.com';
    process.env.GOOGLE_STAFF_SIGNIN_CLIENT_SECRET = 'google-client-secret';
    global.fetch.mockResolvedValueOnce(okJson({ issuer: 'https://accounts.google.com' }));
    expect((await checkOpsPlatform('google_staff_signin', upsert)).status).toBe('healthy');

    process.env.POSTMASTER_REFRESH_TOKEN = 'pm-ref';
    process.env.GMAIL_CLIENT_ID = 'gid';
    process.env.GMAIL_CLIENT_SECRET = 'gsec';
    global.fetch.mockResolvedValueOnce(okJson({ access_token: 'ya29.pm' }));
    expect((await checkOpsPlatform('google_postmaster', upsert)).status).toBe('healthy');

    // Falls back to stored Gmail OAuth refresh_token in email_sync_state when POSTMASTER_REFRESH_TOKEN is unset.
    delete process.env.POSTMASTER_REFRESH_TOKEN;
    mockDbFirst.mockResolvedValueOnce({ refresh_token: 'gmail-stored-ref' });
    global.fetch.mockResolvedValueOnce(okJson({ access_token: 'ya29.gmail-fallback' }));
    expect((await checkOpsPlatform('google_postmaster', upsert)).status).toBe('healthy');

    process.env.GOOGLE_SMTP_PASSWORD = 'app-password';
    mockSmtpVerify.mockResolvedValueOnce(true);
    expect((await checkOpsPlatform('google_smtp', upsert)).status).toBe('healthy');
    expect(mockCreateTransport).toHaveBeenCalledWith(expect.objectContaining({
      connectionTimeout: 8000,
      greetingTimeout: 8000,
      socketTimeout: 8000,
    }));
    expect(mockSmtpClose).toHaveBeenCalledTimes(1);

    mockSmtpVerify.mockRejectedValueOnce(Object.assign(new Error('535 Invalid login password=secret123'), { responseCode: 535 }));
    const smtpBad = await checkOpsPlatform('google_smtp', upsert);
    expect(smtpBad.status).toBe('expired');
    expect(smtpBad.lastError).not.toContain('secret123');

    process.env.OPEN_METEO_API_KEY = 'om-key';
    global.fetch.mockRejectedValueOnce(new Error('Request failed apikey=om-key'));
    const omErr = await checkOpsPlatform('open_meteo', upsert);
    expect(omErr.status).toBe('error');
    expect(omErr.lastError).not.toContain('om-key');

    process.env.INDEXNOW_KEY = 'abc123key';
    process.env.INDEXNOW_HOST = 'www.wavespestcontrol.com';
    global.fetch.mockResolvedValueOnce(okJson('abc123key'));
    expect((await checkOpsPlatform('indexnow', upsert)).status).toBe('healthy');

    global.fetch.mockResolvedValueOnce(okJson('wrong-body'));
    expect((await checkOpsPlatform('indexnow', upsert)).status).toBe('error');
  });
});
