const express = require('express');
const http = require('http');

let mockBeforeRow = null;
let mockUpdatedRow = null;
const mockDeletedHistoryFor = [];

const mockDb = jest.fn();
mockDb.fn = { now: jest.fn(() => 'NOW()') };
mockDb.transaction = jest.fn(async (cb) => {
  const trx = jest.fn((table) => {
    if (table === 'seo_target_keywords') {
      return {
        where: jest.fn(() => ({
          forUpdate: jest.fn(() => ({ first: jest.fn(async () => mockBeforeRow) })),
          update: jest.fn((updates) => ({
            returning: jest.fn(async () => [mockUpdatedRow || { ...mockBeforeRow, ...updates }]),
          })),
        })),
      };
    }
    if (table === 'seo_rank_history') {
      return {
        where: jest.fn((col, val) => ({
          del: jest.fn(async () => { mockDeletedHistoryFor.push({ col, val }); return 1; }),
        })),
      };
    }
    throw new Error(`Unexpected table ${table}`);
  });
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
jest.mock('../config/feature-gates', () => ({ isEnabled: () => true }));

const router = require('../routes/admin-seo-v2');

function requestPut(path, body) {
  return new Promise((resolve, reject) => {
    const app = express();
    app.use(express.json());
    app.use('/api/admin/seo', router);
    const server = http.createServer(app);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      const payload = JSON.stringify(body);
      const req = http.request({
        hostname: '127.0.0.1', port, path: `/api/admin/seo${path}`, method: 'PUT',
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) },
      }, (res) => {
        let data = '';
        res.on('data', (c) => { data += c; });
        res.on('end', () => server.close(() => resolve({ status: res.statusCode, body: JSON.parse(data) })));
      });
      req.on('error', (err) => server.close(() => reject(err)));
      req.write(payload);
      req.end();
    });
  });
}

beforeEach(() => {
  mockBeforeRow = null;
  mockUpdatedRow = null;
  mockDeletedHistoryFor.length = 0;
  jest.clearAllMocks();
});

describe('PUT /api/admin/seo/keywords/manage/:id', () => {
  test('clears seo_rank_history when keyword or primary_city changes', async () => {
    mockBeforeRow = { id: 'kw-1', keyword: 'pest control bradenton', primary_city: 'Bradenton', priority: 1 };
    const res = await requestPut('/keywords/manage/kw-1', { city: 'Sarasota', priority: 1 });
    expect(res.status).toBe(200);
    expect(res.body.keyword.primary_city).toBe('Sarasota');
    expect(mockDeletedHistoryFor).toEqual([{ col: 'keyword_id', val: 'kw-1' }]);
  });

  test('preserves seo_rank_history when only metadata fields (notes, priority, status) change', async () => {
    mockBeforeRow = { id: 'kw-1', keyword: 'pest control bradenton', primary_city: 'Bradenton', priority: 1 };
    const res = await requestPut('/keywords/manage/kw-1', { notes: 'updated note', priority: 2, status: 'active' });
    expect(res.status).toBe(200);
    expect(res.body.keyword.priority).toBe(2);
    expect(mockDeletedHistoryFor).toHaveLength(0);
  });
});
