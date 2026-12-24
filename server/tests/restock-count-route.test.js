// POST /admin/inventory/restock-requests/:id/count: the office only, and only the named fields reach the shared domain.
jest.mock('../models/db', () => Object.assign(jest.fn(), { schema: { hasTable: jest.fn().mockResolvedValue(true) } }));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/inventory-operations', () => ({ changeRestockCount: jest.fn(), updateRestockRequest: jest.fn() }));
let mockRole = 'admin';
jest.mock('../middleware/admin-auth', () => {
  const actual = jest.requireActual('../middleware/admin-auth');
  return { ...actual, adminAuthenticate: (req, _res, next) => { req.technicianId = 'staff-1'; req.techRole = mockRole; next(); } };
});

const express = require('express');
const { changeRestockCount, updateRestockRequest } = require('../services/inventory-operations');
const router = require('../routes/admin-inventory');

const REQUEST_ID = '11111111-2222-4333-8444-555555555555';

async function post(body, id = REQUEST_ID, path = 'count') {
  const app = express();
  app.use(express.json());
  app.use('/admin/inventory', router);
  const server = app.listen(0);
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/admin/inventory/restock-requests/${id}/${path}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  } finally {
    await new Promise((r) => server.close(r));
  }
}

beforeEach(() => { mockRole = 'admin'; changeRestockCount.mockReset().mockResolvedValue({ request: { id: REQUEST_ID, status: 'open' } }); });

test('passes the count, the size and the amount the screen showed', async () => {
  const res = await post({ count: 2, sizeKey: 'pack:78:fl_oz', expectedQuantity: 78, status: 'received' });
  expect(res).toMatchObject({ status: 200, body: { success: true, request: { id: REQUEST_ID } } });
  expect(changeRestockCount).toHaveBeenCalledWith(REQUEST_ID, { count: 2, sizeKey: 'pack:78:fl_oz', expectedQuantity: 78 }, { actorId: 'staff-1' });
});

test('taking a product off the list passes the amount the screen showed', async () => {
  updateRestockRequest.mockResolvedValue({ request: { id: REQUEST_ID, status: 'cancelled' } });
  expect((await post({ action: 'cancel', expectedQuantity: 78 }, REQUEST_ID, 'action')).status).toBe(200);
  expect(updateRestockRequest).toHaveBeenCalledWith(REQUEST_ID, { action: 'cancel', note: undefined, expectedQuantity: 78 }, expect.any(Object));
});

test('a technician is refused and nothing changes', async () => {
  mockRole = 'technician';
  expect((await post({ count: 2 })).status).toBe(403);
  expect(changeRestockCount).not.toHaveBeenCalled();
});

test('a refusal keeps its code and the current size', async () => {
  changeRestockCount.mockRejectedValue(Object.assign(new Error('The size of this product changed.'), { statusCode: 409, code: 'order_size_changed', details: { orderSize: { key: 'pack:64:fl_oz' } } }));
  expect(await post({ count: 2 })).toEqual({ status: 409, body: { error: 'The size of this product changed.', code: 'order_size_changed', orderSize: { key: 'pack:64:fl_oz' } } });
  expect((await post({ count: 2 }, 'nope')).status).toBe(400);
});
