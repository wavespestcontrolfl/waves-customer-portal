// Tax > unpaid invoices: a failed read is an error, never an empty "All caught up!" list.
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';

const mockDb = jest.fn(() => {
  const b = {};
  for (const m of ['leftJoin', 'whereIn', 'whereNull', 'select', 'orderBy']) b[m] = jest.fn(() => b);
  b.then = (resolve, reject) => Promise.reject(new Error('read failed')).then(resolve, reject);
  return b;
});
jest.mock('../models/db', () => mockDb);
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../middleware/admin-auth', () => ({
  requireAdmin: (_req, _res, next) => next(),
  adminAuthenticate: (_req, _res, next) => next(),
  requireTechOrAdmin: (_req, _res, next) => next(),
}));

const express = require('express');

test('a failed invoices read answers an error and does not fall back to payments', async () => {
  const app = express();
  app.use('/tax', require('../routes/admin-tax'));
  app.use((err, _req, res, _next) => res.status(500).json({ error: err.message }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const res = await fetch(`http://127.0.0.1:${server.address().port}/tax/accounts-receivable`);
  const body = await res.json();
  await new Promise((resolve) => server.close(resolve));
  expect(res.status).toBe(500);
  expect(body).toEqual({ error: 'read failed' });
  expect(mockDb.mock.calls.map(([table]) => table)).toEqual(['invoices']);
});
