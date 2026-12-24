// The equipment list gives everyone the item's stock picture, and never an uploaded photo or its storage key.
const mockRows = [];
jest.mock('../models/db', () => {
  const query = new Proxy({}, { get: (_t, key) => (key === 'then' ? (resolve) => resolve(mockRows) : () => query) });
  return Object.assign(jest.fn(() => query), { raw: jest.fn((sql) => sql) });
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
let mockRole = 'admin';
jest.mock('../middleware/admin-auth', () => {
  const actual = jest.requireActual('../middleware/admin-auth');
  return { ...actual, adminAuthenticate: (req, _res, next) => { req.technicianId = 'staff-1'; req.techRole = mockRole; next(); } };
});

const express = require('express');
const { productThumb } = require('../services/product-thumbs');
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
beforeEach(() => { mockRole = 'admin'; mockRows.length = 0; });

test.each(['admin', 'technician'])('the list gives the stock picture and nothing of an uploaded photo (%s)', async (role) => {
  mockRole = role;
  mockRows.push({ id: ITEM, name: 'Hannay Powered Hose Reel', photo_s3_key: 'a' }, { id: 'b', name: 'Synthetic pump', photo_s3_key: null });
  const { equipment } = (await call('')).body;
  expect(equipment.map((e) => e.photoUrl)).toEqual([productThumb('Hannay Powered Hose Reel'), null]);
  expect(equipment[0].photoUrl).toMatch(/^data:image/);
  expect(equipment[0]).not.toHaveProperty('photo_s3_key');
});
