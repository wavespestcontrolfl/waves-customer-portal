// GET /api/admin/dashboard/calls-this-month through the real admin guard. The month's own SQL is covered by
// call-log-analytics-postgres.test.js.
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../middleware/staff-call-recording-privacy', () => ({ installStaffCallRecordingPrivacy: () => {} }));

const mockMonth = { start: '2026-12-01', total: 3, sources: [{ kind: 'google_ads', label: 'Google Ads', segment: 'new_lead', count: 3 }] };
const mockLoad = jest.fn(async () => mockMonth);
jest.mock('../services/call-log-analytics', () => ({ loadCurrentMonth: (...a) => mockLoad(...a) }));

let mockTechRow = { id: 'admin-1', role: 'admin', employment_status: 'active', auth_token_version: 1, must_change_password: false };
jest.mock('../models/db', () => {
  const dbFn = jest.fn((table) => {
    if (table === 'technicians') {
      return { where: () => ({ first: async () => mockTechRow }) };
    }
    throw new Error(`unexpected table ${table}`);
  });
  return dbFn;
});

const express = require('express');
const jwt = require('jsonwebtoken');
const router = require('../routes/admin-dashboard');

const adminToken = jwt.sign({ type: 'access', tokenVersion: 1, technicianId: 'admin-1', scope: 'staff' }, process.env.JWT_SECRET);
const techToken = jwt.sign({ type: 'access', tokenVersion: 1, technicianId: 'tech-1', scope: 'staff' }, process.env.JWT_SECRET);

let server; let base;
beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/admin/dashboard', router);
  await new Promise((resolve) => { server = app.listen(0, resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});
afterAll(() => new Promise((resolve) => server.close(resolve)));

const get = (token) => fetch(`${base}/api/admin/dashboard/calls-this-month`, { headers: { Authorization: `Bearer ${token}` } });

test('an admin reads this month\'s calls by source', async () => {
  const res = await get(adminToken);
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual(mockMonth);
});

test('a technician is refused before any call is counted', async () => {
  mockLoad.mockClear();
  mockTechRow = { ...mockTechRow, id: 'tech-1', role: 'technician' };
  const res = await get(techToken);
  expect(res.status).toBe(403);
  expect(mockLoad).not.toHaveBeenCalled();
});
