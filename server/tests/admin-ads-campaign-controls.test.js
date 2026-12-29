/**
 * Budget on the PPC page: a campaign linked to Google gets a new budget in the
 * portal only when Google takes it. Otherwise the page would show the new
 * amount while Google keeps spending the old one. (Pause and Start:
 * admin-ads-pause-enable.test.js.)
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../middleware/admin-auth', () => ({
  ...jest.requireActual('../middleware/admin-auth'),
  adminAuthenticate: (req, _res, next) => { req.techRole = 'admin'; req.technicianId = 'admin-1'; return next(); },
}));
const mockSetBudget = jest.fn();
jest.mock('../services/ads/budget-manager', () => ({ MAX_DAILY_BUDGET: 1000, setBudget: (...a) => mockSetBudget(...a) }));
jest.mock('../models/db', () => jest.fn(() => {
  const q = { where: () => q, first: async () => ({ id: 'c-1', platform: 'google_ads', platform_campaign_id: '123', status: 'active' }) };
  return q;
}));

const express = require('express');

let server;
let base;
beforeAll((done) => {
  const app = express();
  app.use(express.json());
  app.use('/ads', require('../routes/admin-ads'));
  server = app.listen(0, () => { base = `http://127.0.0.1:${server.address().port}/ads/campaigns/c-1`; done(); });
});
afterAll((done) => { server.close(done); });

async function saveBudget(budget) {
  const res = await fetch(`${base}/budget`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ budget }) });
  return { status: res.status, body: await res.json() };
}

test('asks for a change that saves nothing unless Google takes it', async () => {
  mockSetBudget.mockResolvedValue({ newBudget: 10, effectiveBudget: 10 });
  expect(await saveBudget(10)).toEqual({ status: 200, body: { newBudget: 10, effectiveBudget: 10 } });
  expect(mockSetBudget).toHaveBeenCalledWith('c-1', 10, 'manual', { requireLivePush: true });
});

test.each([['live_push_failed', 502], ['live_push_unavailable', 422]])('passes on why nothing was saved (%s)', async (code, status) => {
  mockSetBudget.mockRejectedValue(Object.assign(new Error('nothing was changed'), { code }));
  const res = await saveBudget(10);
  expect(res.status).toBe(status);
  expect(res.body.error).toBe('nothing was changed');
});
