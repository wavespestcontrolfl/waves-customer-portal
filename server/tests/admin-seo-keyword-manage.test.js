const express = require('express');
const http = require('http');

let mockBeforeRow = null;
let mockLastKeywordUpdates = null;
const mockStampedHistory = [];
const mockHistoryQueries = [];

const mockDb = jest.fn((table) => {
  if (table === 'seo_target_keywords') {
    const q = {
      where: jest.fn(() => q),
      orderBy: jest.fn(() => q),
      then: (resolve) => Promise.resolve(mockBeforeRow ? [mockBeforeRow] : []).then(resolve),
    };
    return q;
  }
  if (table === 'seo_rank_history') {
    const q = {
      where: jest.fn(() => q),
      whereRaw: jest.fn((sql, bindings) => { mockHistoryQueries.push({ sql, bindings }); return q; }),
      orderBy: jest.fn(() => q),
      first: jest.fn(async () => null),
    };
    return q;
  }
  throw new Error(`Unexpected db table ${table}`);
});
mockDb.fn = { now: jest.fn(() => 'NOW()') };
mockDb.transaction = jest.fn(async (cb) => {
  const trx = jest.fn((table) => {
    if (table === 'seo_target_keywords') {
      return {
        where: jest.fn(() => ({
          forUpdate: jest.fn(() => ({ first: jest.fn(async () => mockBeforeRow) })),
          update: jest.fn((updates) => {
            mockLastKeywordUpdates = updates;
            return { returning: jest.fn(async () => [{ ...mockBeforeRow, ...updates }]) };
          }),
        })),
      };
    }
    if (table === 'seo_rank_history') {
      return {
        where: jest.fn((col, val) => ({
          whereRaw: jest.fn((sql) => ({
            update: jest.fn(async (patch) => {
              mockStampedHistory.push({ col, val, sql, patch });
              return 1;
            }),
          })),
        })),
      };
    }
    throw new Error(`Unexpected table ${table}`);
  });
  trx.raw = jest.fn((sql, bindings) => ({ sql, bindings }));
  return cb(trx);
});

jest.mock('../models/db', () => mockDb);
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (_req, _res, next) => next(),
  requireAdmin: (_req, _res, next) => next(),
  requireTechOrAdmin: (_req, _res, next) => next(),
}));
for (const m of [
  'search-console-v2', 'seo-advisor', 'serp-analyzer', 'backlink-monitor',
  'gsc-links-importer', 'ai-overview-tracker', 'content-qa', 'cannibalization',
  'content-decay', 'refresh-audit', 'citation-auditor', 'conversion-funnel',
  'site-rollup', 'geo-grid-tracker', 'site-auditor', 'aio-gap-sweep',
]) {
  jest.mock(`../services/seo/${m}`, () => ({}));
}
jest.mock('../services/csv-generators', () => ({ geoGridToCSV: jest.fn() }));

const router = require('../routes/admin-seo-v2');

function requestApi(method, path, body) {
  return new Promise((resolve, reject) => {
    const app = express();
    app.use(express.json());
    app.use('/api/admin/seo', router);
    const server = http.createServer(app);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      const payload = body ? JSON.stringify(body) : '';
      const headers = body ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {};
      const req = http.request({
        hostname: '127.0.0.1', port, path: `/api/admin/seo${path}`, method, headers,
      }, (res) => {
        let data = '';
        res.on('data', (c) => { data += c; });
        res.on('end', () => server.close(() => resolve({ status: res.statusCode, body: JSON.parse(data) })));
      });
      req.on('error', (err) => server.close(() => reject(err)));
      if (payload) req.write(payload);
      req.end();
    });
  });
}

const requestPut = (path, body) => requestApi('PUT', path, body);

beforeEach(() => {
  mockBeforeRow = null;
  mockLastKeywordUpdates = null;
  mockStampedHistory.length = 0;
  mockHistoryQueries.length = 0;
  jest.clearAllMocks();
});

describe('PUT /api/admin/seo/keywords/manage/:id', () => {
  test('preserves history by stamping unkeyed legacy snapshots with the prior query_key and clears stored positions on keyword or city edit', async () => {
    mockBeforeRow = {
      id: 'kw-1', keyword: 'pest control bradenton', primary_city: 'Bradenton',
      priority: 1, current_position: 4, best_position: 2,
    };
    const res = await requestPut('/keywords/manage/kw-1', { city: 'Sarasota', priority: 1 });
    expect(res.status).toBe(200);
    expect(res.body.keyword.primary_city).toBe('Sarasota');
    expect(mockLastKeywordUpdates.current_position).toBeNull();
    expect(mockLastKeywordUpdates.best_position).toBeNull();
    expect(mockStampedHistory).toHaveLength(1);
    expect(mockStampedHistory[0]).toMatchObject({ col: 'keyword_id', val: 'kw-1' });
    expect(JSON.parse(mockStampedHistory[0].patch.serp_features.bindings[0])).toEqual({
      query_key: 'pest control bradenton|bradenton',
    });
  });

  test('keeps explicit replacement positions when supplied alongside a keyword or city edit', async () => {
    mockBeforeRow = {
      id: 'kw-1', keyword: 'pest control bradenton', primary_city: 'Bradenton',
      priority: 1, current_position: 4, best_position: 2,
    };
    const res = await requestPut('/keywords/manage/kw-1', { keyword: 'mosquito control', current_position: 7, best_position: 5 });
    expect(res.status).toBe(200);
    expect(mockLastKeywordUpdates.current_position).toBe(7);
    expect(mockLastKeywordUpdates.best_position).toBe(5);
    expect(mockStampedHistory).toHaveLength(1);
  });

  test('leaves seo_rank_history and stored positions untouched when only metadata fields change', async () => {
    mockBeforeRow = {
      id: 'kw-1', keyword: 'pest control bradenton', primary_city: 'Bradenton',
      priority: 1, current_position: 4, best_position: 2,
    };
    const res = await requestPut('/keywords/manage/kw-1', { notes: 'updated note', priority: 2, status: 'active' });
    expect(res.status).toBe(200);
    expect(res.body.keyword.priority).toBe(2);
    expect(mockLastKeywordUpdates.current_position).toBeUndefined();
    expect(mockLastKeywordUpdates.best_position).toBeUndefined();
    expect(mockStampedHistory).toHaveLength(0);
  });

  test('GET /keywords/manage filters latest rank history by the keyword query_key', async () => {
    mockBeforeRow = { id: 'kw-1', keyword: 'mosquito control', primary_city: 'Sarasota', priority: 1, current_position: null };
    const res = await requestApi('GET', '/keywords/manage');
    expect(res.status).toBe(200);
    expect(mockHistoryQueries).toEqual([
      expect.objectContaining({
        sql: expect.stringContaining("serp_features->>'query_key' = ?"),
        bindings: ['mosquito control|sarasota'],
      }),
    ]);
  });
});
