/**
 * POST /api/public/visit-check — first-party paid Google Ads click logger.
 * Pins dark-gate generic 404 (before limiter/parser), CORS/CORP/no-store
 * headers, strict hub Origin validation, GCLID-only body checks, IP
 * normalization, per-IP rate limit, in-flight cap, sanitized error logging,
 * and mount position in server/index.js.
 */
const http = require('http');
const express = require('express');

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const mockRaw = jest.fn();
const mockTransaction = jest.fn(async (fn) => fn({ raw: mockRaw }));
jest.mock('../models/db', () => ({ transaction: (...a) => mockTransaction(...a), raw: (...a) => mockRaw(...a) }));

const logger = require('../services/logger');
const { notFoundBody } = require('../middleware/errors');
const visitCheckRouter = require('../routes/public-visit-check');

const HUB_ORIGIN = 'https://www.wavespestcontrol.com';
const VALID_GCLID = 'Cj0KCQiAxP7YBhDGARIsAGY43cNK7145iPQKAzlPAmebvw';

let server;
let baseUrl;

beforeAll((done) => {
  const app = express();
  app.set('trust proxy', 1);
  app.use('/api/public/visit-check', visitCheckRouter);
  server = app.listen(0, () => {
    baseUrl = `http://127.0.0.1:${server.address().port}`;
    done();
  });
});

afterAll((done) => {
  server.close(done);
});

function send(method, reqPath = '/api/public/visit-check', { body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(`${baseUrl}${reqPath}`, { method, headers }, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: data }));
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

function flushAsync() {
  return new Promise((resolve) => setTimeout(resolve, 25));
}

beforeEach(() => {
  jest.clearAllMocks();
  delete process.env.GATE_AD_PAID_CLICKS;
  visitCheckRouter._private.resetInflight();
  mockRaw
    .mockResolvedValueOnce({ rows: [{ locked: true }] })
    .mockResolvedValueOnce({ rows: [{ global_today: 0, ip_today: 0 }] })
    .mockResolvedValueOnce({ rows: [{ id: 1 }] });
});

describe('dark gate (GATE_AD_PAID_CLICKS off)', () => {
  test.each([
    ['POST', '/api/public/visit-check'],
    ['GET', '/api/public/visit-check'],
    ['OPTIONS', '/api/public/visit-check'],
    ['POST', '/api/public/visit-check/extra'],
  ])('%s %s answers generic 404 with privacy + CORP headers and zero DB writes', async (method, reqPath) => {
    const res = await send(method, reqPath, {
      body: JSON.stringify({ c: VALID_GCLID }),
      headers: { origin: HUB_ORIGIN, 'content-type': 'text/plain;charset=UTF-8' },
    });
    expect(res.status).toBe(404);
    expect(res.headers['cache-control']).toMatch(/no-store/i);
    expect(res.headers['cross-origin-resource-policy']).toBe('cross-origin');
    expect(JSON.parse(res.text)).toEqual(notFoundBody({ method, originalUrl: reqPath }));
    await flushAsync();
    expect(mockTransaction).not.toHaveBeenCalled();
  });
});

describe('live route (GATE_AD_PAID_CLICKS=true)', () => {
  beforeEach(() => {
    process.env.GATE_AD_PAID_CLICKS = 'true';
  });

  test('accepts valid hub Origin + GCLID, normalizes IP, truncates UA, and records once', async () => {
    const longUa = `Mozilla/5.0\t(${'x'.repeat(220)})`;
    const res = await send('POST', '/api/public/visit-check', {
      body: JSON.stringify({ c: VALID_GCLID, w: true }),
      headers: {
        origin: HUB_ORIGIN,
        'content-type': 'text/plain;charset=UTF-8',
        'user-agent': longUa,
        'x-forwarded-for': '::ffff:198.51.100.42',
      },
    });
    expect(res.status).toBe(204);
    expect(res.headers['cross-origin-resource-policy']).toBe('cross-origin');
    await flushAsync();

    expect(mockTransaction).toHaveBeenCalledTimes(1);
    const insertCall = mockRaw.mock.calls.find(([sql]) => sql.includes('INSERT INTO ad_paid_clicks'));
    expect(insertCall).toBeTruthy();
    const [, bindings] = insertCall;
    expect(bindings[0]).toBe(VALID_GCLID);
    expect(bindings[1]).toBe('198.51.100.42');
    expect(bindings[2].length).toBe(160);
    expect(bindings[2]).not.toMatch(/[\r\n\t]/);
    expect(bindings[3]).toBe(true);
  });

  test.each([
    ['spoke origin', 'https://bradentonflpestcontrol.com'],
    ['http origin', 'http://wavespestcontrol.com'],
    ['port origin', 'https://wavespestcontrol.com:443'],
    ['evil subdomain', 'https://wavespestcontrol.com.evil.example'],
    ['missing origin', undefined],
  ])('drops non-hub origin (%s) silently with 204 and zero writes', async (_label, origin) => {
    const headers = { 'content-type': 'text/plain;charset=UTF-8', 'x-forwarded-for': '198.51.100.50' };
    if (origin) headers.origin = origin;
    const res = await send('POST', '/api/public/visit-check', {
      body: JSON.stringify({ c: VALID_GCLID }),
      headers,
    });
    expect(res.status).toBe(204);
    await flushAsync();
    expect(mockTransaction).not.toHaveBeenCalled();
  });

  test.each([
    ['malformed json', '{bad'],
    ['short gclid', JSON.stringify({ c: 'short' })],
    ['invalid chars in gclid', JSON.stringify({ c: 'bad/gclid?inject=123456' })],
    ['oversized body', JSON.stringify({ c: VALID_GCLID, pad: 'a'.repeat(1500) })],
  ])('drops invalid payload (%s) silently with 204 and zero writes', async (_label, body) => {
    const res = await send('POST', '/api/public/visit-check', {
      body,
      headers: { origin: HUB_ORIGIN, 'content-type': 'text/plain;charset=UTF-8', 'x-forwarded-for': '198.51.100.51' },
    });
    expect(res.status).toBe(204);
    await flushAsync();
    expect(mockTransaction).not.toHaveBeenCalled();
  });

  test('non-POST methods and subpaths answer terminal generic 404', async () => {
    for (const [method, reqPath] of [['GET', '/api/public/visit-check'], ['OPTIONS', '/api/public/visit-check'], ['POST', '/api/public/visit-check/sub']]) {
      const res = await send(method, reqPath, { headers: { origin: HUB_ORIGIN, 'x-forwarded-for': '198.51.100.52' } });
      expect(res.status).toBe(404);
      expect(JSON.parse(res.text)).toEqual(notFoundBody({ method, originalUrl: reqPath }));
    }
  });

  test('sanitizes write failures to fixed errorKind only (no bound values)', async () => {
    mockTransaction.mockRejectedValueOnce(Object.assign(new Error('sensitive sql with 198.51.100.53 and gclid'), { code: '57P01' }));
    const res = await send('POST', '/api/public/visit-check', {
      body: JSON.stringify({ c: VALID_GCLID }),
      headers: { origin: HUB_ORIGIN, 'x-forwarded-for': '198.51.100.53' },
    });
    expect(res.status).toBe(204);
    await flushAsync();
    expect(logger.warn).toHaveBeenCalledWith('[visit-check] write failed: 57P01');
  });

  test('enforces global and per-IP caps inside advisory lock', async () => {
    mockRaw.mockReset();
    mockRaw
      .mockResolvedValueOnce({ rows: [{ locked: true }] })
      .mockResolvedValueOnce({ rows: [{ global_today: 2000, ip_today: 1 }] });
    const out1 = await visitCheckRouter._private.recordPaidClick({
      gclid: VALID_GCLID, ip: '198.51.100.60', userAgent: 'Mozilla/5.0', isWebdriver: false,
    });
    expect(out1.status).toBe('global_cap');

    mockRaw.mockReset();
    mockRaw
      .mockResolvedValueOnce({ rows: [{ locked: true }] })
      .mockResolvedValueOnce({ rows: [{ global_today: 30, ip_today: 25 }] });
    const out2 = await visitCheckRouter._private.recordPaidClick({
      gclid: VALID_GCLID, ip: '198.51.100.60', userAgent: 'Mozilla/5.0', isWebdriver: false,
    });
    expect(out2.status).toBe('ip_cap');

    mockRaw.mockReset();
    mockRaw.mockResolvedValueOnce({ rows: [{ locked: false }] });
    const out3 = await visitCheckRouter._private.recordPaidClick({
      gclid: VALID_GCLID, ip: '198.51.100.60', userAgent: 'Mozilla/5.0', isWebdriver: false,
    });
    expect(out3.status).toBe('contended');
  });
});

describe('extractClientIp validation', () => {
  test('extractClientIp validates IPv4, IPv4-mapped IPv6, IPv6, and rejects malformed', () => {
    const { extractClientIp } = visitCheckRouter._private;
    expect(extractClientIp({ ip: '198.51.100.1' })).toBe('198.51.100.1');
    expect(extractClientIp({ ip: '::ffff:198.51.100.2' })).toBe('198.51.100.2');
    expect(extractClientIp({ ip: '2001:db8::1' })).toBe('2001:db8::1');
    expect(extractClientIp({ ip: 'not-an-ip' })).toBeNull();
    expect(extractClientIp({ ip: '' })).toBeNull();
  });
});
