/**
 * POST /api/admin/wiki/update/:slug and POST /api/admin/wiki/generate —
 * retired 2026-11-29 (owner unification): agronomic wiki AI page generation
 * is permanently removed so no DEEP-model generation calls can fire.
 */

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, _res, next) => { req.technician = { role: 'admin' }; next(); },
  requireAdmin: (_req, _res, next) => next(),
}));
jest.mock('../services/agronomic-wiki', () => ({
  getPage: jest.fn(),
  trackIdFromPage: jest.requireActual('../services/agronomic-wiki').trackIdFromPage,
}));

const express = require('express');
const router = require('../routes/admin-wiki');

let server;
let baseUrl;
beforeAll((done) => {
  const app = express();
  app.use(express.json());
  app.use('/api/admin/wiki', router);
  server = app.listen(0, () => {
    baseUrl = `http://127.0.0.1:${server.address().port}`;
    done();
  });
});
afterAll((done) => { server.close(done); });

test('POST /api/admin/wiki/update/:slug returns 410 Gone (AI generation retired)', async () => {
  const res = await fetch(`${baseUrl}/api/admin/wiki/update/track/st-augustine`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  });
  expect(res.status).toBe(410);
  const body = await res.json();
  expect(body.error).toMatch(/retired/i);
});

test('POST /api/admin/wiki/generate returns 410 Gone (AI generation retired)', async () => {
  const res = await fetch(`${baseUrl}/api/admin/wiki/generate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ category: 'product', subject: 'Talstar P' }),
  });
  expect(res.status).toBe(410);
  const body = await res.json();
  expect(body.error).toMatch(/retired/i);
});
