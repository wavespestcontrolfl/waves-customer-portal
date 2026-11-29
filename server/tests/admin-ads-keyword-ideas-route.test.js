/**
 * GET /api/admin/ads/keyword-ideas — read-only SWFL Google Ads Keyword Planner endpoint.
 * Behind the same owner-only admin guard as the rest of admin-ads.js.
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';
jest.setTimeout(30000);

let mockCurrentRole = 'admin';
const mockGenerateKeywordIdeas = jest.fn();

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../middleware/admin-auth', () => {
  const actual = jest.requireActual('../middleware/admin-auth');
  return {
    ...actual,
    adminAuthenticate: (req, _res, next) => {
      req.technician = { id: 'staff-1', role: mockCurrentRole };
      req.technicianId = 'staff-1';
      req.techRole = mockCurrentRole;
      return next();
    },
  };
});
jest.mock('../models/db', () => jest.fn(() => { throw new Error('keyword-ideas reads no DB table'); }));
jest.mock('../services/ads/google-keyword-planner', () => ({
  generateKeywordIdeas: (...args) => mockGenerateKeywordIdeas(...args),
}));
jest.mock('../services/ads/google-ads', () => {
  throw new Error('google-ads SDK module must not load directly from admin-ads router');
});

const express = require('express');
const adsRouter = require('../routes/admin-ads');

let server;
let baseUrl;
beforeAll((done) => {
  const app = express();
  app.use(express.json());
  app.use('/api/admin/ads', adsRouter);
  server = app.listen(0, () => {
    baseUrl = `http://127.0.0.1:${server.address().port}`;
    done();
  });
});
afterAll((done) => { server.close(done); });

async function get(path) {
  const res = await fetch(`${baseUrl}${path}`);
  let json = null;
  try { json = await res.json(); } catch { /* no body */ }
  return { status: res.status, body: json || {} };
}

beforeEach(() => {
  mockCurrentRole = 'admin';
  mockGenerateKeywordIdeas.mockReset();
});

describe('GET /api/admin/ads/keyword-ideas', () => {
  test('returns 400 when neither keywords nor url is provided', async () => {
    const res = await get('/api/admin/ads/keyword-ideas');
    expect(res.status).toBe(400);
    expect(mockGenerateKeywordIdeas).not.toHaveBeenCalled();
  });

  test('passes parsed keywords, geo, and limit to the planner service', async () => {
    const payload = {
      configured: true,
      ideas: [{ keyword: 'pest control bradenton', avgMonthlySearches: 1300, competition: 'HIGH', lowTopOfPageBidDollars: 6.45, highTopOfPageBidDollars: 18.75, monthlySearchVolumes: [] }],
      nextPageToken: null,
      totalSize: 1,
      geoTargetConstants: ['geoTargetConstants/1014963'],
      language: 'languageConstants/1000',
    };
    mockGenerateKeywordIdeas.mockResolvedValue(payload);

    const res = await get('/api/admin/ads/keyword-ideas?keywords=pest+control+bradenton,termite+inspection&geo=bradenton&limit=20');

    expect(res.status).toBe(200);
    expect(res.body).toEqual(payload);
    expect(mockGenerateKeywordIdeas).toHaveBeenCalledWith({
      keywords: ['pest control bradenton', 'termite inspection'],
      url: null,
      geoTargets: ['bradenton'],
      pageSize: 20,
      pageToken: null,
    });
  });

  test('is owner-only like the rest of admin-ads', async () => {
    mockCurrentRole = 'technician';
    const res = await get('/api/admin/ads/keyword-ideas?keywords=ants');
    expect(res.status).toBe(403);
    expect(mockGenerateKeywordIdeas).not.toHaveBeenCalled();
  });

  test('maps 502 upstream Google Ads errors cleanly', async () => {
    const err = new Error('Google Ads Keyword Planner failed: quota');
    err.statusCode = 502;
    mockGenerateKeywordIdeas.mockRejectedValue(err);

    const res = await get('/api/admin/ads/keyword-ideas?keywords=ants');
    expect(res.status).toBe(502);
    expect(res.body.error).toContain('quota');
  });
});
