// GET /admin/inventory/photos: the stock pictures, for both roles. Nobody uploads a product photo.
jest.mock('../models/db', () => Object.assign(jest.fn(), { schema: { hasTable: jest.fn().mockResolvedValue(true) } }));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/product-photos', () => ({ allProductPhotos: jest.fn() }));
let mockRole = 'admin';
jest.mock('../middleware/admin-auth', () => {
  const actual = jest.requireActual('../middleware/admin-auth');
  return { ...actual, adminAuthenticate: (req, _res, next) => { req.technicianId = 'staff-1'; req.techRole = mockRole; next(); } };
});

const express = require('express');
const { allProductPhotos } = require('../services/product-photos');
const router = require('../routes/admin-inventory');

const PRODUCT = '11111111-2222-4333-8444-555555555555';

async function call(path, options) {
  const app = express();
  app.use('/admin/inventory', router);
  const server = app.listen(0);
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/admin/inventory${path}`, options);
    return { status: res.status, body: await res.json() };
  } finally {
    await new Promise((r) => server.close(r));
  }
}

test('a technician reads the pictures, and only pictures', async () => {
  mockRole = 'technician';
  allProductPhotos.mockResolvedValue({ [PRODUCT]: 'https://signed.example/a' });
  expect(await call('/photos')).toEqual({ status: 200, body: { photos: { [PRODUCT]: 'https://signed.example/a' } } });
});

test('a technician reads one large picture by its name', async () => {
  mockRole = 'technician';
  const { body } = await call('/photos?large=acelepryn');
  expect(body.photo).toMatch(/^data:image\/webp;base64,/);
  expect(await call('/photos?large=nope')).toEqual({ status: 200, body: { photo: null } });
});
