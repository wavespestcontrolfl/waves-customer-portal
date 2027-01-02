// GET /api/admin/job-costs/margins: admin only, and only the two periods the screen offers. No database.
const mockGetRealMargins = jest.fn();
const mockPlanned = jest.fn(async () => ['goals']);
let mockRole = 'admin';
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/real-margins', () => ({ PERIODS: [3, 12], getRealMargins: (...args) => mockGetRealMargins(...args) }));
jest.mock('../services/planned-margins', () => ({ plannedServices: async (...args) => mockPlanned(...args), besideMade: async (_db, ...args) => args }));
const mockTrend = jest.fn(async () => ({ lines: [] }));
jest.mock('../services/margin-trend', () => ({ getMarginTrend: () => mockTrend() }));
jest.mock('../services/margin-rows', () => ({ offeredServices: async () => ({ names: ['Flea Control Service'] }) }));
jest.mock('../middleware/admin-auth', () => ({
  ...jest.requireActual('../middleware/admin-auth'),
  adminAuthenticate: (req, _res, next) => { req.techRole = mockRole; req.technician = { role: mockRole }; next(); },
}));

const express = require('express');

const app = express().use('/job-costs', require('../routes/admin-job-costs'));
let server;
const get = async (query = '') => {
  const response = await fetch(`http://127.0.0.1:${server.address().port}/job-costs/margins${query}`);
  return { status: response.status, body: await response.json() };
};
const trend = async () => (await fetch(`http://127.0.0.1:${server.address().port}/job-costs/margins/trend`)).status;

beforeAll((done) => { server = app.listen(0, '127.0.0.1', done); });
afterAll((done) => { server.close(done); });

beforeEach(() => { mockRole = 'admin'; mockGetRealMargins.mockReset().mockResolvedValue({ buyerRate: 35, services: [{ key: 'pest' }], programs: { usage: [] }, byName: { Flea: { visits: 4 } } }); });

it('reads three months unless twelve are asked for, sends no services the screen does not draw, and hands the goals what it has read', async () => {
  expect((await get()).status).toBe(200);
  expect((await get('?months=12')).body).toEqual({ buyerRate: 35, targetPct: 45, planned: [['goals'], { byName: { Flea: { visits: 4 } } }, { names: ['Flea Control Service'] }] });
  expect(mockPlanned).toHaveBeenLastCalledWith(expect.anything(), { known: { buyerRate: 35, programs: { usage: [] } } });
  expect(mockGetRealMargins.mock.calls.map(([, options]) => options)).toEqual([{ months: 3 }, { months: 12 }]);
});

it.each(['?months=6', '?months=abc', '?months=', '?months=3&months=12'])('refuses %s', async (query) => {
  expect((await get(query)).status).toBe(400);
  expect(mockGetRealMargins).not.toHaveBeenCalled();
});

it('refuses a technician', async () => {
  mockRole = 'technician';
  expect((await get()).status).toBe(403);
  expect(await trend()).toBe(403);
  expect(mockTrend).not.toHaveBeenCalled();
  expect(mockGetRealMargins).not.toHaveBeenCalled();
});

it('sends the chart to an admin', async () => {
  expect(await trend()).toBe(200);
});
