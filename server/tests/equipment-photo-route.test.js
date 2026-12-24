// POST /admin/equipment/equipment/:id/photo is the office's only; the list gives everyone the picture's link, never its storage key.
const mockRows = [];
jest.mock('../models/db', () => {
  const query = new Proxy({}, { get: (_t, key) => (key === 'then' ? (resolve) => resolve(mockRows) : () => query) });
  return Object.assign(jest.fn(() => query), { raw: jest.fn((sql) => sql) });
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/product-photos', () => ({ setEquipmentPhoto: jest.fn(), equipmentPhotoFor: jest.fn(async ({ name, photo_s3_key: key }) => (key ? `https://signed.example/${key}` : `starter:${name}`)) }));
let mockRole = 'admin';
jest.mock('../middleware/admin-auth', () => {
  const actual = jest.requireActual('../middleware/admin-auth');
  return { ...actual, adminAuthenticate: (req, _res, next) => { req.technicianId = 'staff-1'; req.techRole = mockRole; next(); } };
});

const express = require('express');
const { setEquipmentPhoto } = require('../services/product-photos');
const router = require('../routes/admin-equipment');

const ITEM = '11111111-2222-4333-8444-555555555555';

async function call(path, options) {
  const app = express();
  app.use('/admin/equipment', router);
  const server = app.listen(0);
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/admin/equipment/equipment${path}`, options);
    return { status: res.status, body: await res.json() };
  } finally {
    await new Promise((r) => server.close(r));
  }
}
function post(field = 'photo', id = ITEM) {
  const form = new FormData();
  form.append(field, new Blob(['synthetic']), 'reel.jpg');
  return call(`/${id}/photo`, { method: 'POST', body: form });
}

beforeEach(() => { mockRole = 'admin'; mockRows.length = 0; setEquipmentPhoto.mockReset().mockResolvedValue({ photoUrl: 'https://signed.example/a' }); });

test('the office saves a photo and gets its link', async () => {
  expect(await post()).toEqual({ status: 200, body: { photoUrl: 'https://signed.example/a' } });
  expect(setEquipmentPhoto).toHaveBeenCalledWith(ITEM, expect.objectContaining({ buffer: Buffer.from('synthetic') }));
});

test('a technician, a bad id, another field and an unknown item save nothing', async () => {
  expect((await post('photo', 'nope')).status).toBe(400);
  expect((await post('other')).status).toBe(400);
  mockRole = 'technician';
  expect((await post()).status).toBe(403);
  expect(setEquipmentPhoto).not.toHaveBeenCalled();
  mockRole = 'admin';
  setEquipmentPhoto.mockRejectedValue(Object.assign(new Error('Equipment not found'), { statusCode: 404 }));
  expect(await post()).toEqual({ status: 404, body: { error: 'Equipment not found' } });
});

test.each(['admin', 'technician'])('the list gives the link and not the storage key (%s)', async (role) => {
  mockRole = role;
  mockRows.push({ id: ITEM, name: 'Synthetic reel', photo_s3_key: 'a' }, { id: 'b', name: 'Synthetic pump', photo_s3_key: null });
  const { equipment } = (await call('')).body;
  expect(equipment.map((e) => e.photoUrl)).toEqual(['https://signed.example/a', 'starter:Synthetic pump']);
  expect(equipment[0]).not.toHaveProperty('photo_s3_key');
});
