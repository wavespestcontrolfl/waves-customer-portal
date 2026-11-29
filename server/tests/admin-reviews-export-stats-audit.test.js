/**
 * Tests for Bug 8 audit fixes:
 *   - GET /api/admin/reviews/export neutralizes CSV formula injection (= + - @ \t \r)
 *   - GET /api/admin/reviews/stats filters unansweredOver24h by whereNotDismissed + active locations
 *     and groups monthlyCounts in America/New_York
 *   - review-gate directLinkLimiter uses rateLimitKey
 *   - server/index.js mounts pre-limiter noStore + rejectUndecodablePath for /api/rate and /api/review
 */

const fs = require('fs');
const path = require('path');

const state = {
  google_reviews: [],
  capturedQueries: [],
};

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/google-business', () => ({}));
jest.mock('../services/review-request', () => ({ firstAskLockVisit: jest.fn(async () => null), sendGatedAsk: jest.fn() }));
jest.mock('../services/review-incentives', () => ({}));
jest.mock('../services/review-reply/publisher', () => ({}));
jest.mock('../services/review-reply/drafter', () => ({}));
jest.mock('../services/review-reply/grounding', () => ({}));
jest.mock('../services/review-reply/runner', () => ({}));
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, _res, next) => { req.technicianId = 'admin-1'; req.techRole = 'admin'; next(); },
  requireAdmin: (_req, _res, next) => next(),
  requireTechOrAdmin: (_req, _res, next) => next(),
}));
jest.mock('../config/locations', () => ({
  WAVES_LOCATIONS: [{ id: 'bradenton', name: 'Bradenton' }, { id: 'sarasota', name: 'Sarasota' }],
  resolveReviewLocationId: () => 'bradenton',
}));

jest.mock('../models/db', () => {
  function makeQuery(table) {
    const rec = { table, calls: [] };
    state.capturedQueries.push(rec);
    const api = {
      where(...args) { rec.calls.push(['where', ...args]); return api; },
      whereIn(...args) { rec.calls.push(['whereIn', ...args]); return api; },
      whereNull(...args) { rec.calls.push(['whereNull', ...args]); return api; },
      whereNotNull(...args) { rec.calls.push(['whereNotNull', ...args]); return api; },
      orWhere(...args) { rec.calls.push(['orWhere', ...args]); return api; },
      orWhereNull(...args) { rec.calls.push(['orWhereNull', ...args]); return api; },
      modify(fn) { rec.calls.push(['modify', fn.name || 'anon']); fn(api); return api; },
      select(...args) { rec.calls.push(['select', ...args]); return api; },
      count(...args) { rec.calls.push(['count', ...args]); return api; },
      groupBy(...args) { rec.calls.push(['groupBy', ...args]); return api; },
      groupByRaw(...args) { rec.calls.push(['groupByRaw', ...args]); return api; },
      orderBy(...args) { rec.calls.push(['orderBy', ...args]); return api; },
      async first() {
        if (rec.calls.some(([m]) => m === 'count')) return { count: '2' };
        if (rec.calls.some(([m, a]) => m === 'select' && a?.__raw?.includes('avg_hours'))) return { avg_hours: '4.2' };
        return {};
      },
      then(resolve, reject) {
        if (table === 'google_reviews' && rec.calls.some(([m]) => m === 'groupByRaw')) {
          return Promise.resolve([{ month: '2026-06', count: '5', avg_rating: '5.0' }]).then(resolve, reject);
        }
        if (table === 'google_reviews' && rec.calls.some(([m]) => m === 'groupBy')) {
          return Promise.resolve([{ star_rating: 5, count: '5' }]).then(resolve, reject);
        }
        return Promise.resolve(state[table] || []).then(resolve, reject);
      },
    };
    return api;
  }
  const db = jest.fn(makeQuery);
  db.raw = (sql) => ({ __raw: sql });
  return db;
});

const express = require('express');
const adminReviewsRouter = require('../routes/admin-reviews');

async function withServer(fn) {
  const app = express();
  app.use(express.json());
  app.use('/api/admin/reviews', adminReviewsRouter);
  app.use((err, _req, res, _next) => res.status(500).json({ error: err.message }));
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}/api/admin/reviews`;
  try {
    return await fn(base);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

beforeEach(() => {
  state.google_reviews = [];
  state.capturedQueries = [];
});

describe('admin-reviews export & stats audit fixes', () => {
  test('GET /export neutralizes spreadsheet formula prefixes (=, +, -, @, \\t, \\r)', async () => {
    state.google_reviews = [
      {
        location_id: 'bradenton',
        reviewer_name: '=CMD|"/C calc"!A0',
        star_rating: 5,
        review_text: '+1+1 "quoted"',
        review_reply: '@SUM(A1:A2)',
        review_created_at: '2026-06-01T12:00:00Z',
        synced_at: '2026-06-01T12:05:00Z',
      },
      {
        location_id: 'sarasota',
        reviewer_name: '-2+3',
        star_rating: 4,
        review_text: '\t=HYPERLINK("https://evil.invalid")',
        review_reply: '\r+bad',
        review_created_at: '2026-06-02T12:00:00Z',
        synced_at: '2026-06-02T12:05:00Z',
      },
    ];

    await withServer(async (base) => {
      const res = await fetch(`${base}/export`);
      expect(res.status).toBe(200);
      const csv = await res.text();
      const lines = csv.split('\n');
      expect(lines[1]).toContain('"\'=CMD|""/C calc""!A0"');
      expect(lines[1]).toContain('"\'+1+1 ""quoted"""');
      expect(lines[1]).toContain('"\'@SUM(A1:A2)"');
      expect(lines[2]).toContain('"\'-2+3"');
      expect(lines[2]).toContain('"\'\t=HYPERLINK(""https://evil.invalid"")"');
      expect(lines[2]).toContain('"\'\r+bad"');
    });
  });

  test('GET /stats filters unansweredOver24h by whereNotDismissed and active locations, and groups monthlyCounts in America/New_York', async () => {
    await withServer(async (base) => {
      const res = await fetch(`${base}/stats`);
      expect(res.status).toBe(200);

      const unansweredQuery = state.capturedQueries.find(
        (q) => q.table === 'google_reviews' && q.calls.some(([m, a]) => m === 'modify' && a === 'whereNotDismissed'),
      );
      expect(unansweredQuery).toBeTruthy();
      expect(unansweredQuery.calls).toContainEqual(['whereIn', 'location_id', ['bradenton', 'sarasota']]);

      const monthlyQuery = state.capturedQueries.find(
        (q) => q.table === 'google_reviews' && q.calls.some(([m]) => m === 'groupByRaw'),
      );
      expect(monthlyQuery).toBeTruthy();
      const groupByRawCall = monthlyQuery.calls.find(([m]) => m === 'groupByRaw');
      expect(groupByRawCall[1]).toBe("TO_CHAR(review_created_at AT TIME ZONE 'America/New_York', 'YYYY-MM')");
      const selectCall = monthlyQuery.calls.find(([m]) => m === 'select');
      expect(selectCall[1].__raw).toContain("AT TIME ZONE 'America/New_York'");
    });
  });

  test('review-gate directLinkLimiter uses rateLimitKey and server/index.js mounts noStore + rejectUndecodablePath ahead of /api/ limiter for /api/rate and /api/review', () => {
    const gateSrc = fs.readFileSync(path.join(__dirname, '..', 'routes', 'review-gate.js'), 'utf8');
    const directBlock = gateSrc.slice(gateSrc.indexOf('const directLinkLimiter'), gateSrc.indexOf('const reviewPageLimiter'));
    expect(directBlock).toContain('keyGenerator: rateLimitKey');

    const indexSrc = fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8');
    const preLimiter = indexSrc.slice(0, indexSrc.indexOf("app.use('/api/',"));
    expect(preLimiter).toContain("app.use('/api/rate', require('./middleware/no-store').noStore)");
    expect(preLimiter).toContain("app.use('/api/review', require('./middleware/no-store').noStore)");
    const undecodableMatch = preLimiter.match(/app\.use\(\[([^\]]+)\],\s*require\('\.\/middleware\/reject-undecodable-path'\)\.rejectUndecodablePath\)/);
    expect(undecodableMatch).not.toBeNull();
    expect(undecodableMatch[1]).toContain("'/api/rate'");
    expect(undecodableMatch[1]).toContain("'/api/review'");
  });
});
