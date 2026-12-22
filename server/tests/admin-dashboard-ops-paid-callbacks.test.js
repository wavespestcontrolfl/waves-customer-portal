// GET /api/admin/dashboard-ops/paid-callbacks feeds the "Paid lead callbacks" card on Today. It names ad campaigns, so
// a technician is refused. Uses the real middleware/admin-auth with a signed token.
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../middleware/staff-call-recording-privacy', () => ({ installStaffCallRecordingPrivacy: () => {} }));
jest.mock('../services/messaging/send-customer-message', () => ({ sendCustomerMessage: jest.fn() }));
jest.mock('../utils/recruiting-thread-scope', () => ({ hideRecruitingThreadsFromNonAdmin: (q) => q, isRecruitingMessageType: () => false }));
const mockPaidCallbacks = jest.fn();
jest.mock('../services/ads/paid-callbacks', () => ({ paidCallbacks: (...a) => mockPaidCallbacks(...a) }));
let mockRole;
jest.mock('../models/db', () => jest.fn((table) => {
  if (table !== 'technicians') throw new Error(`unexpected table ${table}`);
  return { where: () => ({ first: async () => ({ id: 'staff-1', role: mockRole, employment_status: 'active', auth_token_version: 1, must_change_password: false }) }) };
}));

const express = require('express');
const jwt = require('jsonwebtoken');
const router = require('../routes/admin-dashboard-ops');

const token = jwt.sign({ type: 'access', tokenVersion: 1, technicianId: 'staff-1', scope: 'staff' }, process.env.JWT_SECRET);
const ROW = { callId: 'call-1', dueAt: '2026-12-20T15:00:00.000Z', possible: false, campaign: 'Search ads' };

let server; let base;
beforeAll(async () => {
  const app = express();
  app.use('/api/admin/dashboard-ops', router);
  app.use((err, _req, res, _next) => res.status(500).json({ error: 'failed' }));
  await new Promise((r) => { server = app.listen(0, r); });
  base = `http://127.0.0.1:${server.address().port}/api/admin/dashboard-ops`;
});
afterAll(() => new Promise((r) => server.close(r)));
beforeEach(() => { mockPaidCallbacks.mockReset().mockResolvedValue([ROW]); });

const read = async (role) => {
  mockRole = role;
  const res = await fetch(`${base}/paid-callbacks`, { headers: { Authorization: `Bearer ${token}` } });
  return { status: res.status, body: await res.json() };
};

test('an admin gets the overdue call-backs', async () => {
  expect(await read('admin')).toEqual({ status: 200, body: { items: [ROW] } });
});

test('a technician is refused and nothing is read', async () => {
  expect((await read('technician')).status).toBe(403);
  expect(mockPaidCallbacks).not.toHaveBeenCalled();
});

// The inbox lists the latest texts of every customer; an unexpected table read would answer 500 here.
test.each(['inbox', 'recent-photos', 'field-leads'])('a technician is refused %s too', async (path) => {
  mockRole = 'technician';
  expect((await fetch(`${base}/${path}`, { headers: { Authorization: `Bearer ${token}` } })).status).toBe(403);
});

test('a failed read is an error, never an empty list', async () => {
  mockPaidCallbacks.mockRejectedValue(new Error('fixture outage'));
  expect(await read('admin')).toEqual({ status: 500, body: { error: 'failed' } });
});
