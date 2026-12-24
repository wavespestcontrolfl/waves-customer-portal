process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';
let mockLogin;
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, _res, next) => { Object.assign(req, mockLogin); next(); },
  requireTechOrAdmin: (_req, _res, next) => next(),
}));
jest.mock('../services/truck-day', () => ({ truckDay: jest.fn(async () => ({ trucks: [] })) }));
jest.mock('../services/truck-stops', () => ({ canPlan: (date) => date !== '2020-01-01', gasFor: jest.fn(async () => []), addStop: jest.fn(async () => ({ id: 'r' })) }));
const express = require('express');
const { truckDay } = require('../services/truck-day');
const { gasFor, addStop } = require('../services/truck-stops');

let server;
beforeAll((done) => { server = express().use(express.json()).use('/api/tech/truck-day', require('../routes/tech-truck-day')).listen(0, '127.0.0.1', done); });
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

test('a technician adds a stop only to their own day, the office to the one it names, and a bad day reaches nothing', async () => {
  const [own, other] = ['10000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000002'];
  const post = async (path, body) => (await fetch(`http://127.0.0.1:${server.address().port}/api/tech/truck-day/${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })).status;
  mockLogin = { techRole: 'technician', technicianId: own };
  expect(await post('stops', { technicianId: other, date: '2099-01-03', stopKey: 'siteone:9' })).toBe(200);
  expect(addStop).toHaveBeenLastCalledWith(expect.objectContaining({ technicianId: own, date: '2099-01-03', stopKey: 'siteone:9' }));
  expect(await post('gas', { technicianId: other, date: '2099-01-03' })).toBe(200);
  expect(gasFor).toHaveBeenLastCalledWith({ technicianId: own, date: '2099-01-03' });
  mockLogin = { techRole: 'admin', technicianId: own };
  expect(await post('gas', { technicianId: other, date: '2099-01-03' })).toBe(200);
  expect(gasFor).toHaveBeenLastCalledWith({ technicianId: other, date: '2099-01-03' });
  gasFor.mockClear();
  expect(await post('gas', { date: '2099-01-03' })).toBe(400);
  expect(await post('gas', { technicianId: other, date: '2020-01-01' })).toBe(400);
  expect(gasFor).not.toHaveBeenCalled();
});
