// Tax > Accounts receivable ages bills with the split every other screen uses (utils/aging-buckets.js).
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';

let mockRows = [];
jest.mock('../models/db', () => jest.fn(() => {
  const b = {};
  for (const m of ['leftJoin', 'whereIn', 'whereNull', 'select', 'orderBy']) b[m] = jest.fn(() => b);
  b.then = (resolve, reject) => Promise.resolve(mockRows).then(resolve, reject);
  return b;
}));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../middleware/admin-auth', () => ({
  requireAdmin: (_req, _res, next) => next(),
  adminAuthenticate: (_req, _res, next) => next(),
  requireTechOrAdmin: (_req, _res, next) => next(),
}));

const express = require('express');
const { addETDays, etDateString } = require('../utils/datetime-et');
const taxRouter = require('../routes/admin-tax'); // loaded here: a cold load can outlast one test's time limit

const daysAgo = (n) => etDateString(addETDays(new Date(), -n));

test('days 30, 60 and 90 stay in their own group, day 91 is over 90, and a bill due today or with no due date is current', async () => {
  mockRows = [0, 1, 30, 31, 60, 61, 90, 91].map((n) => ({ id: `d${n}`, total: '10', due_date: daysAgo(n) }));
  mockRows.push({ id: 'none', total: '10', due_date: null, created_at: `${daysAgo(200)}T12:00:00Z` });
  mockRows.push({ id: 'later', total: '10', due_date: daysAgo(-5) });
  const app = express();
  app.use('/tax', taxRouter);
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const body = await (await fetch(`http://127.0.0.1:${server.address().port}/tax/accounts-receivable`)).json();
  await new Promise((resolve) => server.close(resolve));
  expect(body.summary).toEqual({ total: 100, count: 10, current: 30, days_30: 20, days_60: 20, days_90: 20, over_90: 10 });
  expect(Object.fromEntries(body.invoices.map((row) => [row.id, [row.daysOverdue, row.bucket]]))).toMatchObject({
    d0: [0, 'current'], d30: [30, 'days_30'], d31: [31, 'days_60'], d90: [90, 'days_90'], d91: [91, 'over_90'],
    none: [0, 'current'], later: [0, 'current'],
  });
});
