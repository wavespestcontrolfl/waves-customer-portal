/**
 * routes/tech-truck-check.js — the truck check tech surface. services/truck-kit.js
 * is mocked; these pin the route layer: the login-derived
 * technician, and the error-code to HTTP-status mapping.
 * Handlers are invoked directly (tests/admin-tech-out-routes.test.js pattern).
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';

jest.mock('../models/db', () => jest.fn());
jest.mock('../services/truck-kit', () => ({
  truckKitStatus: jest.fn(),
  recordTruckCheck: jest.fn(),
}));

jest.mock('../services/truck-photos', () => ({ saveTruckPhotos: jest.fn(), truckPhotosDue: jest.fn(async () => true) }));

jest.mock('../services/equipment-maintenance', () => ({ servicesDueOn: jest.fn(async () => [{ task: 'Oil change', unit: 'miles', left: 400 }]) }));

const truckKit = require('../services/truck-kit');
const { saveTruckPhotos, truckPhotosDue } = require('../services/truck-photos');
const { servicesDueOn } = require('../services/equipment-maintenance');
const router = require('../routes/tech-truck-check');

function layerFor(method, path) {
  return router.stack.find((l) => l.route && l.route.path === path && l.route.methods[method]);
}

async function run(method, { body = {}, path = '/', checkPhotos } = {}) {
  const layer = layerFor(method, path);
  if (!layer) throw new Error(`route not found: ${method.toUpperCase()} /`);
  const handler = layer.route.stack[layer.route.stack.length - 1].handle;
  const res = {
    statusCode: 200, body: null, headers: {},
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; },
    set(k, v) { this.headers[k] = v; return this; },
  };
  let nextErr;
  await handler({ body, checkPhotos, technicianId: 'tech-1', techRole: 'technician' }, res, (err) => { nextErr = err; });
  if (nextErr) throw nextErr;
  return res;
}

beforeEach(() => jest.clearAllMocks());

test('GET reads the status of the signed-in technician and never caches it', async () => {
  truckKit.truckKitStatus.mockResolvedValue({ enabled: true, truck: { id: 'v1' }, kit: [], lastCheck: null, due: false });
  const res = await run('get');
  expect(res.body).toEqual(expect.objectContaining({ enabled: true, truck: { id: 'v1' } }));
  expect(truckKit.truckKitStatus).toHaveBeenCalledWith('tech-1');
  expect(res.headers['Cache-Control']).toBe('private, no-store');
});

test('GET gives each item the stock picture Equipment shows, and null where there is none', async () => {
  truckKit.truckKitStatus.mockResolvedValue({ truck: { id: 'v1' }, kit: [{ id: 'e1', name: 'B&G 1 gal sprayer N124-S', open_issue: null }, { id: 'e2', name: 'Sample hose reel', open_issue: 'missing' }] });
  const { kit } = (await run('get')).body;
  expect(kit[0]).toEqual({ id: 'e1', name: 'B&G 1 gal sprayer N124-S', open_issue: null, photoUrl: expect.stringMatching(/^data:image\/webp;base64,/) });
  expect(kit[1]).toEqual({ id: 'e2', name: 'Sample hose reel', open_issue: 'missing', photoUrl: null });
});

test('GET says whether the truck photos are due, and never for a login without a truck', async () => {
  truckKit.truckKitStatus.mockResolvedValue({ truck: { id: 'v1' }, kit: [] });
  expect((await run('get')).body.photosDue).toBe(true);
  expect(truckPhotosDue).toHaveBeenCalledWith('v1');
  truckKit.truckKitStatus.mockResolvedValue({ truck: null, kit: [] });
  expect((await run('get')).body.photosDue).toBe(false);
});

test('GET lists the service the truck is due for, and none for a login without a truck', async () => {
  truckKit.truckKitStatus.mockResolvedValue({ truck: { id: 'v1' }, kit: [] });
  expect((await run('get')).body.services).toEqual([{ task: 'Oil change', unit: 'miles', left: 400 }]);
  expect(servicesDueOn).toHaveBeenCalledWith('v1');
  truckKit.truckKitStatus.mockResolvedValue({ truck: null, kit: [] });
  expect((await run('get')).body.services).toEqual([]);
});

test('POST /photos saves a set for the signed-in technician, and a refusal keeps its status', async () => {
  const checkPhotos = new Map([['front', [{}]]]);
  const send = () => run('post', { path: '/photos', body: { vehicleId: 'v1', clientKey: 'page-key-0001', technicianId: 'someone-else' }, checkPhotos });
  saveTruckPhotos.mockResolvedValue({ id: 's1' });
  expect(await send()).toMatchObject({ statusCode: 201, body: { set: { id: 's1' } } });
  expect(saveTruckPhotos).toHaveBeenCalledWith({ technicianId: 'tech-1', vehicleId: 'v1', clientKey: 'page-key-0001', files: checkPhotos });
  saveTruckPhotos.mockRejectedValue(Object.assign(new Error('Open it again.'), { code: 'kit_changed' }));
  expect(await send()).toMatchObject({ statusCode: 409, body: { error: 'Open it again.', code: 'kit_changed' } });
  saveTruckPhotos.mockRejectedValue(Object.assign(new Error('Only JPG'), { statusCode: 415 }));
  expect((await send()).statusCode).toBe(415);
});

test('POST passes the page\'s idempotency key through', async () => {
  await run('post', { body: { results: [], clientKey: 'page-key-0001' } });
  expect(truckKit.recordTruckCheck).toHaveBeenCalledWith(expect.objectContaining({ clientKey: 'page-key-0001' }));
});

test('POST records a check for the signed-in technician and answers 201', async () => {
  truckKit.recordTruckCheck.mockResolvedValue({ check: { id: 'k1' } });
  const results = [{ equipmentId: 'e1', state: 'present' }];
  const res = await run('post', { body: { vehicleId: 'v1', results } });
  expect(res.statusCode).toBe(201);
  expect(res.body).toEqual({ check: { id: 'k1' } });
  expect(truckKit.recordTruckCheck).toHaveBeenCalledWith({ technicianId: 'tech-1', vehicleId: 'v1', results, clientKey: null });
});

test('POST maps the service errors: no truck 404, bad results 400, changed kit 409 with the kit', async () => {
  const fail = (code, extra = {}) => Object.assign(new Error(code), { code, ...extra });
  truckKit.recordTruckCheck.mockRejectedValueOnce(fail('no_truck'));
  expect((await run('post')).statusCode).toBe(404);
  truckKit.recordTruckCheck.mockRejectedValueOnce(fail('invalid_results'));
  expect((await run('post')).statusCode).toBe(400);
  truckKit.recordTruckCheck.mockRejectedValueOnce(fail('kit_changed', { kit: [{ id: 'e2' }] }));
  const res = await run('post');
  expect(res.statusCode).toBe(409);
  expect(res.body).toEqual({ error: 'kit_changed', code: 'kit_changed', kit: [{ id: 'e2' }] });
  truckKit.recordTruckCheck.mockRejectedValueOnce(fail('ambiguous_truck'));
  expect((await run('post')).statusCode).toBe(409);
  truckKit.truckKitStatus.mockRejectedValueOnce(fail('ambiguous_truck'));
  const two = await run('get');
  expect(two.statusCode).toBe(409);
  expect(two.body).toEqual({ error: 'ambiguous_truck', code: 'ambiguous_truck' });
  truckKit.recordTruckCheck.mockRejectedValueOnce(new Error('db down'));
  await expect(run('post')).rejects.toThrow('db down');
});
