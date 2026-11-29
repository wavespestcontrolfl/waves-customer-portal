const http = require('http');
const express = require('express');

jest.mock('@aws-sdk/client-s3', () => ({
  S3Client: jest.fn(() => ({ send: jest.fn(async () => ({})) })),
  PutObjectCommand: jest.fn((input) => ({ input })),
  GetObjectCommand: jest.fn(),
}));
jest.mock('@aws-sdk/s3-request-presigner', () => ({ getSignedUrl: jest.fn() }));
jest.mock('../config', () => ({
  s3: { region: 'test', bucket: 'synthetic-test' },
  twilio: { accountSid: 'AC-test', authToken: 'synthetic' },
}));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/google-business', () => ({
  createPost: jest.fn(),
  getConfiguredLocations: jest.fn(async () => []),
}));

const {
  normalizeTrustedHostname,
  resolveTrustedWavesUrl,
  isTrustedWavesUrl,
} = require('../utils/trusted-waves-url');
const { resolveAllowedTwilioMediaUrl, isAllowedTwilioMediaUrl } = require('../services/sms-media');
const socialSeriesRouter = require('../routes/social-series-ingest');
const posthogRouter = require('../routes/posthog-ingest');
const linkedin = require('../services/linkedin');
const socialMedia = require('../services/social-media');

describe('trusted-waves-url (CodeQL #189, #190, #192)', () => {
  const prevCdn = process.env.SOCIAL_MEDIA_CDN_DOMAIN;
  afterEach(() => {
    if (prevCdn === undefined) delete process.env.SOCIAL_MEDIA_CDN_DOMAIN;
    else process.env.SOCIAL_MEDIA_CDN_DOMAIN = prevCdn;
  });

  test('normalizeTrustedHostname strips scheme/path and rejects IPs and internal names', () => {
    expect(normalizeTrustedHostname('https://cdn.example.com/social-media')).toBe('cdn.example.com');
    expect(normalizeTrustedHostname('127.0.0.1')).toBe('');
    expect(normalizeTrustedHostname('169.254.169.254')).toBe('');
    expect(normalizeTrustedHostname('localhost')).toBe('');
    expect(normalizeTrustedHostname('internal.local')).toBe('');
    expect(normalizeTrustedHostname('cdn.example.com:8443')).toBe('');
    expect(normalizeTrustedHostname('user:pass@cdn.example.com')).toBe('');
  });

  test('resolveTrustedWavesUrl allows canonical Waves + CDN URLs and rejects ports/userinfo/IPs/off-host', () => {
    const env = { SOCIAL_MEDIA_CDN_DOMAIN: 'https://cdn.example.com/media' };
    expect(resolveTrustedWavesUrl('https://www.wavespestcontrol.com/images/a.jpg?v=1', { env }))
      .toBe('https://www.wavespestcontrol.com/images/a.jpg?v=1');
    expect(resolveTrustedWavesUrl('https://wavespestcontrol.com/blog/', { env }))
      .toBe('https://wavespestcontrol.com/blog/');
    expect(resolveTrustedWavesUrl('https://cdn.example.com/social-media/hero.jpg', { env }))
      .toBe('https://cdn.example.com/social-media/hero.jpg');

    for (const bad of [
      'http://www.wavespestcontrol.com/images/a.jpg',
      'https://www.wavespestcontrol.com:8443/images/a.jpg',
      'https://user:pw@www.wavespestcontrol.com/images/a.jpg',
      'https://evilwavespestcontrol.com/a.jpg',
      'https://wavespestcontrol.com.evil.com/a.jpg',
      'https://169.254.169.254/latest/meta-data',
      'https://www.wavespestcontrol.com/a\r\nb',
      'https://www.wavespestcontrol.com/\\evil',
      null,
      123,
    ]) {
      expect(resolveTrustedWavesUrl(bad, { env })).toBeNull();
      expect(isTrustedWavesUrl(bad, { env })).toBe(false);
    }
  });

  test('linkedin._isTrustedImageUrl and socialMedia.isTrustedImageHost enforce the shared guard', () => {
    process.env.SOCIAL_MEDIA_CDN_DOMAIN = 'cdn.example.com';
    expect(linkedin._isTrustedImageUrl('https://cdn.example.com/a.jpg')).toBe(true);
    expect(linkedin._isTrustedImageUrl('https://cdn.example.com:8443/a.jpg')).toBe(false);
    expect(socialMedia.isTrustedImageHost('https://www.wavespestcontrol.com/a.jpg')).toBe(true);
    expect(socialMedia.isTrustedImageHost('https://www.wavespestcontrol.com:8443/a.jpg')).toBe(false);
    expect(socialMedia.isTrustedImageHost('https://user@www.wavespestcontrol.com/a.jpg')).toBe(false);
  });
});

describe('sms-media Twilio SSRF guard (CodeQL #188)', () => {
  test('accepts exact Twilio media URL for configured AccountSid and returns canonical URL', () => {
    const url = 'https://api.twilio.com/2010-04-01/Accounts/AC-test/Messages/SM-test/Media/ME-0';
    expect(resolveAllowedTwilioMediaUrl(url, { AccountSid: 'AC-test', MessageSid: 'SM-test' })).toBe(url);
    expect(isAllowedTwilioMediaUrl(url, { AccountSid: 'AC-test', MessageSid: 'SM-test' })).toBe(true);
  });

  test('rejects mismatched AccountSid, ports, userinfo, query/hash, traversal, and extra segments', () => {
    const base = { AccountSid: 'AC-test', MessageSid: 'SM-test' };
    for (const bad of [
      'http://api.twilio.com/2010-04-01/Accounts/AC-test/Messages/SM-test/Media/ME-0',
      'https://api.twilio.com:8443/2010-04-01/Accounts/AC-test/Messages/SM-test/Media/ME-0',
      'https://user:pass@api.twilio.com/2010-04-01/Accounts/AC-test/Messages/SM-test/Media/ME-0',
      'https://api.twilio.com/2010-04-01/Accounts/AC-test/Messages/SM-test/Media/ME-0?x=1',
      'https://api.twilio.com/2010-04-01/Accounts/AC-test/Messages/SM-test/Media/ME-0#frag',
      'https://api.twilio.com/2010-04-01/Accounts/AC-test/Messages/SM-test/Media/..',
      'https://api.twilio.com/2010-04-01/Accounts/AC-test/Messages/SM-test/Media/ME-0/extra',
      'https://api.twilio.com/2010-04-01/Accounts/AC-test/Messages/SM-test/Media/',
      'https://evil.example.com/2010-04-01/Accounts/AC-test/Messages/SM-test/Media/ME-0',
    ]) {
      expect(resolveAllowedTwilioMediaUrl(bad, base)).toBeNull();
      expect(isAllowedTwilioMediaUrl(bad, base)).toBe(false);
    }

    expect(
      resolveAllowedTwilioMediaUrl(
        'https://api.twilio.com/2010-04-01/Accounts/AC-other/Messages/SM-test/Media/ME-0',
        { AccountSid: 'AC-other', MessageSid: 'SM-test' },
      ),
    ).toBeNull();
  });
});

describe('social-series-ingest parameter tampering guards (CodeQL #207-#210)', () => {
  test('matchesSignature returns false for non-Buffer or non-string type without throwing', () => {
    const { matchesSignature } = socialSeriesRouter._private;
    expect(matchesSignature(['not', 'a', 'buffer'], 'image/jpeg')).toBe(false);
    expect(matchesSignature({ length: 16, 0: 0xff, 1: 0xd8, 2: 0xff }, 'image/jpeg')).toBe(false);
    expect(matchesSignature('RIFF1234WEBP1234', 'image/webp')).toBe(false);
    expect(matchesSignature(null, 'image/png')).toBe(false);
    expect(matchesSignature(Buffer.from([0xff, 0xd8, 0xff, 0xe0]), ['image/jpeg'])).toBe(false);
  });

  test('ingestAuth safely handles non-string authorization headers without throwing', () => {
    const prev = process.env.SOCIAL_SERIES_INGEST_TOKEN;
    process.env.SOCIAL_SERIES_INGEST_TOKEN = 'secret-token';
    try {
      const { ingestAuth } = socialSeriesRouter._private;
      const status = jest.fn(() => ({ json: jest.fn() }));
      const next = jest.fn();
      ingestAuth({ headers: { authorization: ['Bearer secret-token'] } }, { status }, next);
      expect(status).toHaveBeenCalledWith(401);
      expect(next).not.toHaveBeenCalled();
    } finally {
      if (prev === undefined) delete process.env.SOCIAL_SERIES_INGEST_TOKEN;
      else process.env.SOCIAL_SERIES_INGEST_TOKEN = prev;
    }
  });
});

describe('posthog-ingest upstreamUrl hardening (CodeQL #191)', () => {
  test('rejects control chars while preserving fixed PostHog origins', () => {
    expect(() => posthogRouter.upstreamUrl({ originalUrl: '/ingest/e/\r\nHost: evil', baseUrl: '/ingest' })).toThrow();
    expect(() => posthogRouter.upstreamUrl({ originalUrl: '/ingest/static/x\x00y', baseUrl: '/ingest' })).toThrow();
    expect(posthogRouter.upstreamUrl({ originalUrl: '/ingest/e/?v=1', baseUrl: '/ingest' }))
      .toBe(`${posthogRouter.API_HOST}/e/?v=1`);
    expect(posthogRouter.upstreamUrl({ originalUrl: '/ingest/static/array.js', baseUrl: '/ingest' }))
      .toBe(`${posthogRouter.ASSET_HOST}/static/array.js`);
  });

  test('proxy anchors fetch to literal ASSET_HOST / API_HOST', async () => {
    const prevGate = process.env.GATE_POSTHOG_INGEST_PROXY;
    const prevFetch = global.fetch;
    process.env.GATE_POSTHOG_INGEST_PROXY = 'true';
    global.fetch = jest.fn(async () => ({
      status: 200,
      headers: new Map([['content-type', 'application/json']]),
      body: null,
    }));
    const app = express();
    app.use('/ingest', posthogRouter);
    const server = app.listen(0);
    try {
      const port = server.address().port;
      const statusCode = await new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port, path: '/ingest/e/?v=1', method: 'POST' }, (res) => {
          res.resume();
          res.on('end', () => resolve(res.statusCode));
        });
        req.on('error', reject);
        req.end('{}');
      });
      expect(statusCode).toBe(200);
      expect(global.fetch).toHaveBeenCalledWith(
        `${posthogRouter.API_HOST}/e/?v=1`,
        expect.objectContaining({ redirect: 'manual' }),
      );
    } finally {
      await new Promise((resolve) => server.close(resolve));
      global.fetch = prevFetch;
      if (prevGate === undefined) delete process.env.GATE_POSTHOG_INGEST_PROXY;
      else process.env.GATE_POSTHOG_INGEST_PROXY = prevGate;
    }
  });
});
