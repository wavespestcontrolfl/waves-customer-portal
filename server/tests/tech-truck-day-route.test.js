process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';
let mockLogin;
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, _res, next) => { Object.assign(req, mockLogin); next(); },
  requireTechOrAdmin: (_req, _res, next) => next(),
}));
jest.mock('../services/truck-day', () => ({ truckDay: jest.fn(async () => ({ trucks: [] })) }));
const express = require('express');
const { truckDay } = require('../services/truck-day');

let server;
beforeAll((done) => { server = express().use('/api/tech/truck-day', require('../routes/tech-truck-day')).listen(0, '127.0.0.1', done); });
afterAll((done) => { server.close(done); });
const read = async (query = '') => (await fetch(`http://127.0.0.1:${server.address().port}/api/tech/truck-day${query}`)).status;

test('a technician is held to their own login, whatever the request names; the office reads all; no technician reads none', async () => {
  mockLogin = { techRole: 'technician', technicianId: 't1' };
  expect(await read('?technicianId=t2')).toBe(200);
  expect(truckDay).toHaveBeenLastCalledWith({ technicianId: 't1', day: null });
  mockLogin = { techRole: 'admin', technicianId: 'a1' };
  expect(await read('?date=2099-01-03')).toBe(200);
  expect(truckDay).toHaveBeenLastCalledWith({ technicianId: null, day: '2099-01-03' });
  expect(await read('?date=soon')).toBe(400);
  truckDay.mockClear();
  mockLogin = { techRole: 'technician', technicianId: null };
  expect(await read()).toBe(403);
  expect(truckDay).not.toHaveBeenCalled();
});
