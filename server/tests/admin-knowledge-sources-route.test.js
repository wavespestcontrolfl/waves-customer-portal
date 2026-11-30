// Retired wiki compiler write routes (410 Gone, still admin-only) + live read-only
// GET /admin/knowledge/ops-rules (admin-only, reads repo wiki/*.md without wiki/_*).
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/knowledge/wiki-qa', () => ({}));
jest.mock('../services/knowledge/wiki-linter', () => ({}));
jest.mock('../services/knowledge-base', () => ({ RETIRED_MIRROR_SOURCES: ['auto-sync', 'wiki-sync', 'wiki-import'] }));

const mockRequireAdmin = jest.fn((req, res, next) => (
  req.headers['x-role'] === 'admin' ? next() : res.status(403).json({ error: 'Admin access required' })
));
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, _res, next) => { req.technicianId = 't1'; next(); },
  requireTechOrAdmin: (_req, _res, next) => next(),
  requireAdmin: (...a) => mockRequireAdmin(...a),
}));

const express = require('express');
const router = require('../routes/admin-knowledge');
const kbRouter = require('../routes/admin-kb');

function withServer(fn) {
  const app = express();
  app.use(express.json());
  app.use('/admin/knowledge', router);
  app.use('/admin/kb', kbRouter);
  app.use((err, _req, res, _next) => res.status(err.status || 500).json({ error: err.message }));
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  return fn(base).finally(() => new Promise((r) => server.close(r)));
}

describe('Retired knowledge compiler/audit routes & live ops-rules endpoint', () => {
  test.each([
    '/admin/knowledge/sources',
    '/admin/knowledge/compile',
    '/admin/knowledge/compile-all',
    '/admin/knowledge/rebuild-index',
    '/admin/knowledge/seed-wiki-folder',
    '/admin/knowledge/import-blog-posts',
    '/admin/kb/audit/run',
  ])('POST %s returns 403 for technician and 410 Gone for admin', async (endpoint) => {
    await withServer(async (base) => {
      const tech = await fetch(`${base}${endpoint}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-role': 'technician' },
        body: JSON.stringify({}),
      });
      expect(tech.status).toBe(403);

      const admin = await fetch(`${base}${endpoint}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-role': 'admin' },
        body: JSON.stringify({}),
      });
      expect(admin.status).toBe(410);
      expect((await admin.json()).error).toMatch(/retired/i);
    });
  });

  test('GET /admin/knowledge/ops-rules is admin-only and serves live read-only wiki/*.md files', async () => {
    await withServer(async (base) => {
      const tech = await fetch(`${base}/admin/knowledge/ops-rules`, {
        headers: { 'x-role': 'technician' },
      });
      expect(tech.status).toBe(403);

      const admin = await fetch(`${base}/admin/knowledge/ops-rules`, {
        headers: { 'x-role': 'admin' },
      });
      expect(admin.status).toBe(200);
      const data = await admin.json();
      expect(Array.isArray(data.rules)).toBe(true);
      expect(data.rules.length).toBeGreaterThanOrEqual(5);
      for (const rule of data.rules) {
        expect(rule.readOnly).toBe(true);
        expect(rule.path).toMatch(/^wiki\/[^_]/);
        expect(rule.content.length).toBeGreaterThan(20);
      }
    });
  });
});
