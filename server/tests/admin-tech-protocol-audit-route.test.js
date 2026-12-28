// /api/admin/tech-protocol-audits (the Audit tab in Staff > Pay): the admin-only guard, the time asked for and the error answer,
// with the service stubbed. The check itself runs against Postgres in lawn-protocol-check-postgres.test.js.
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, res, next) => {
    if (!req.headers['x-test-role']) return res.status(401).json({ error: 'Admin authentication required' });
    return next();
  },
  requireAdmin: (req, res, next) => (req.headers['x-test-role'] === 'admin' ? next() : res.status(403).json({ error: 'Admin access required' })),
}));
jest.mock('../services/lawn-protocol-check', () => ({ lawnProtocolCheck: jest.fn() }));

const express = require('express');
const logger = require('../services/logger');
const { lawnProtocolCheck } = require('../services/lawn-protocol-check');
const router = require('../routes/admin-tech-protocol-audit');

describe('/api/admin/tech-protocol-audits', () => {
  let server;
  const get = (query = '', role = 'admin') => fetch(`http://127.0.0.1:${server.address().port}/${query}`, { headers: role ? { 'x-test-role': role } : {} });

  beforeAll(() => new Promise((resolve) => { server = express().use(router).listen(0, '127.0.0.1', resolve); }));
  afterAll(() => new Promise((resolve) => { server.close(resolve); }));
  beforeEach(() => { lawnProtocolCheck.mockReset().mockResolvedValue({ buckets: [] }); });

  test('no login is 401 and a technician login is 403, before any read', async () => {
    expect((await get('', null)).status).toBe(401);
    expect((await get('', 'technician')).status).toBe(403);
    expect(lawnProtocolCheck).not.toHaveBeenCalled();
  });

  test('answers the check for the time asked for, six months by default, uncached', async () => {
    const res = await get();
    expect(await res.json()).toEqual({ buckets: [] });
    expect(res.headers.get('cache-control')).toBe('no-store');
    await get('?period=year');
    expect(lawnProtocolCheck.mock.calls).toEqual([['6m'], ['year']]);
    expect((await get('?period=nope')).status).toBe(400);
  });

  test('a database failure answers a plain 500 and logs a code only: no SQL, no customer name', async () => {
    lawnProtocolCheck.mockRejectedValueOnce(Object.assign(new Error("select ... 'Sample Customer' failed"), { code: '57014' }));
    const res = await get();
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Could not check the visits.' });
    expect(logger.error.mock.calls.flat().join()).toMatch(/57014/);
    expect(logger.error.mock.calls.flat().join()).not.toMatch(/sample customer|select/i);
  });
});
