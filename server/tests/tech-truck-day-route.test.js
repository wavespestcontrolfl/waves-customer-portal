process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';
let mockLogin;
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, _res, next) => { Object.assign(req, mockLogin); next(); },
  requireTechOrAdmin: (_req, _res, next) => next(),
}));
jest.mock('../services/truck-day', () => ({ truckDay: jest.fn(async () => ({ trucks: [] })) }));
jest.mock('../services/truck-stops', () => ({ canPlan: (date) => date !== '2020-01-01', gasFor: jest.fn(async () => []), addStop: jest.fn(async () => ({ id: 'r' })) }));
jest.mock('../services/truck-stock', () => ({ recordTruckCount: jest.fn(async () => ({ id: 'm' })) }));
const { recordTruckCount } = require('../services/truck-stock');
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

test('a technician counts only their own truck, the office the one it names, and a refusal keeps its reason', async () => {
  const [own, other, productId, truckId] = [1, 2, 3, 4].map((n) => `10000000-0000-4000-8000-00000000000${n}`);
  const count = async (body) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/tech/truck-day/count`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return [res.status, await res.json()];
  };
  const body = { technicianId: other, truckId, productId, quantity: 12, unit: 'fl oz' };
  mockLogin = { techRole: 'technician', technicianId: own };
  expect((await count(body))[0]).toBe(200);
  expect(recordTruckCount).toHaveBeenLastCalledWith({ ...body, technicianId: own, actor: { id: own, role: 'technician' } });
  mockLogin = { techRole: 'admin', technicianId: own };
  await count(body);
  expect(recordTruckCount).toHaveBeenLastCalledWith({ ...body, actor: { id: own, role: 'admin' } });
  recordTruckCount.mockClear();
  expect((await count({ ...body, productId: 'x' }))[0]).toBe(400);
  expect((await count({ ...body, truckId: undefined }))[0]).toBe(400);
  expect((await count({ ...body, technicianId: undefined }))[0]).toBe(400);
  expect(recordTruckCount).not.toHaveBeenCalled();
  recordTruckCount.mockRejectedValueOnce(Object.assign(new Error('No truck'), { status: 409, isOperational: true }));
  expect(await count(body)).toEqual([409, { error: 'No truck' }]);
});
