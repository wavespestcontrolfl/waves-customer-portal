process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';
let mockLogin;
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, _res, next) => { Object.assign(req, mockLogin); next(); },
  requireTechOrAdmin: (_req, _res, next) => next(),
}));
jest.mock('../services/truck-day', () => ({ truckDay: jest.fn(async () => ({ trucks: [] })), gasByTechnician: jest.fn(async ([id]) => ({ [id]: { percent: 22 } })) }));
jest.mock('../services/truck-stops', () => ({ canPlan: (date) => date !== '2020-01-01', gasFor: jest.fn(async () => []), addStop: jest.fn(async () => ({ id: 'r' })) }));
jest.mock('../services/truck-stock', () => ({ recordTruckCount: jest.fn(async () => ({ id: 'm' })) }));
jest.mock('../services/procurement/siteone-ready', () => ({ waitingOrders: jest.fn(async () => [{}, {}]), keptUntil: jest.fn(async () => '2099-01-05'), pickUp: jest.fn(async ({ number }) => ({ number })) }));
const { keptUntil, pickUp } = require('../services/procurement/siteone-ready');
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
  expect(await post('stops', { technicianId: other, date: '2099-01-03', stopKey: 'siteone:9', number: 'M900000001' })).toBe(200);
  expect(addStop).toHaveBeenLastCalledWith(expect.objectContaining({ technicianId: own, date: '2099-01-03', stopKey: 'siteone:9' }));
  expect(addStop.mock.lastCall[0].preview).toBe(false);
  expect(await post('stops/preview', { technicianId: other, date: '2099-01-03', stopKey: 'siteone:9', number: 'M900000001' })).toBe(200);
  expect(addStop.mock.lastCall[0]).toMatchObject({ technicianId: own, preview: true });
  expect(await addStop.mock.lastCall[0].keptUntil('the open transaction')).toBe('2099-01-05');
  expect(keptUntil).toHaveBeenLastCalledWith('siteone:9', { number: 'M900000001', conn: 'the open transaction' });
  expect(await post('gas', { technicianId: other, date: '2099-01-03' })).toBe(200);
  expect(gasFor).toHaveBeenLastCalledWith({ technicianId: own, date: '2099-01-03', percent: 22 });
  mockLogin = { techRole: 'admin', technicianId: own };
  expect(await post('gas', { technicianId: other, date: '2099-01-03' })).toBe(200);
  expect(gasFor).toHaveBeenLastCalledWith({ technicianId: other, date: '2099-01-03', percent: 22 });
  gasFor.mockClear();
  expect(await post('gas', { date: '2099-01-03' })).toBe(400);
  expect(await post('gas', { technicianId: other, date: '2020-01-01' })).toBe(400);
  expect(gasFor).not.toHaveBeenCalled();
});

test('how many orders wait is a number for both, and Picked up keeps who tapped it, whatever the request names', async () => {
  const url = `http://127.0.0.1:${server.address().port}/api/tech/truck-day`;
  const collect = (body) => fetch(`${url}/picked-up`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  for (const techRole of ['technician', 'admin']) {
    mockLogin = { techRole, technicianId: 't1' };
    expect(await (await fetch(`${url}/ready`)).json()).toEqual({ count: 2 });
    expect(await (await collect({ number: 'M900000001', technicianId: 't2' })).json()).toEqual({ number: 'M900000001' });
    expect(pickUp).toHaveBeenLastCalledWith({ number: 'M900000001', technicianId: 't1' });
  }
  pickUp.mockRejectedValueOnce(Object.assign(new Error('No such order is ready.'), { status: 404, isOperational: true }));
  const refused = await collect({});
  expect([refused.status, await refused.json()]).toEqual([404, { error: 'No such order is ready.' }]);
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
