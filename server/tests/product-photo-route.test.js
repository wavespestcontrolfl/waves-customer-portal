// POST /admin/inventory/:id/photo: the office only, one image.
jest.mock('../models/db', () => Object.assign(jest.fn(), { schema: { hasTable: jest.fn().mockResolvedValue(true) } }));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/product-photos', () => ({ setProductPhoto: jest.fn(), productPhotoUrl: jest.fn() }));
let mockRole = 'admin';
jest.mock('../middleware/admin-auth', () => {
  const actual = jest.requireActual('../middleware/admin-auth');
  return { ...actual, adminAuthenticate: (req, _res, next) => { req.technicianId = 'staff-1'; req.techRole = mockRole; next(); } };
});

const express = require('express');
const { setProductPhoto } = require('../services/product-photos');
const router = require('../routes/admin-inventory');

const PRODUCT = '11111111-2222-4333-8444-555555555555';

async function post(field = 'photo', id = PRODUCT) {
  const app = express();
  app.use('/admin/inventory', router);
  const server = app.listen(0);
  const form = new FormData();
  form.append(field, new Blob(['synthetic']), 'jug.jpg');
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/admin/inventory/${id}/photo`, { method: 'POST', body: form });
    return { status: res.status, body: await res.json() };
  } finally {
    await new Promise((r) => server.close(r));
  }
}

beforeEach(() => { mockRole = 'admin'; setProductPhoto.mockReset().mockResolvedValue({ photoUrl: 'https://signed.example/a' }); });

test('the office saves a photo and gets its link', async () => {
  expect(await post()).toEqual({ status: 200, body: { success: true, photoUrl: 'https://signed.example/a' } });
  expect(setProductPhoto).toHaveBeenCalledWith(PRODUCT, expect.objectContaining({ originalname: 'jug.jpg', buffer: Buffer.from('synthetic') }));
});

test('a technician, a bad id, another field and a refused picture save nothing', async () => {
  expect((await post('photo', 'nope')).status).toBe(400);
  expect((await post('other')).status).toBe(400);
  mockRole = 'technician';
  expect((await post()).status).toBe(403);
  expect(setProductPhoto).not.toHaveBeenCalled();
  mockRole = 'admin';
  setProductPhoto.mockRejectedValue(Object.assign(new Error('Product not found'), { statusCode: 404 }));
  expect(await post()).toEqual({ status: 404, body: { error: 'Product not found' } });
});
