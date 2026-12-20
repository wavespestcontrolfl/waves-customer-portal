// Admin audit 12-19: thirteen Inventory writes save who made the change from
// req.adminUser, which sign-in never set, so every one saved "admin" or nobody.
// Here sign-in sets exactly what production's adminAuthenticate sets.
let mockSignedIn;
let mockWrites;
jest.mock('../models/db', () => {
  const db = jest.fn((table) => {
    const query = { where: () => query, first: async () => undefined,
      update: async (fields) => { mockWrites.push({ table, fields }); return 1; } };
    return query;
  });
  db.raw = jest.fn();
  db.schema = { hasTable: async () => true };
  return db;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, _res, next) => {
    req.technician = mockSignedIn;
    req.technicianId = mockSignedIn.id;
    req.techRole = mockSignedIn.role;
    next();
  },
  requireTechOrAdmin: (_req, _res, next) => next(),
  requireAdmin: (req, res, next) => (req.techRole === 'admin' ? next() : res.status(403).json({ error: 'Admin access required' })),
}));
const mockCreateRestockRequest = jest.fn();
jest.mock('../services/inventory-operations', () => ({ createRestockRequest: mockCreateRestockRequest }));
// The visit named in the request is one of the technician's own.
jest.mock('../services/technician-visit-scope', () => ({ technicianCurrentVisitFilter: () => ({ first: async () => ({ id: 'visit-1' }) }) }));
jest.mock('../services/job-card', () => ({ standardOrderFor: async () => ({ name: 'Synthetic Herbicide', unit: 'oz', quantity: 1 }) }));

const express = require('express');
const http = require('http');
const router = require('../routes/admin-inventory');

const VISIT = '22222222-2222-4222-8222-222222222222';
const PRODUCT = '33333333-3333-4333-8333-333333333333';
let server;
beforeAll((done) => {
  const app = express();
  app.use(express.json(), router);
  server = http.createServer(app).listen(0, '127.0.0.1', done);
});
afterAll((done) => { server.close(done); });
beforeEach(() => {
  mockWrites = [];
  mockSignedIn = { id: '11111111-1111-4111-8111-111111111111', name: 'Synthetic Admin', role: 'admin' };
  mockCreateRestockRequest.mockReset();
});

async function post(path, body) {
  const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}),
  });
  return { status: res.status, body: await res.json() };
}

describe('rejecting a price', () => {
  test('saves the signed-in person and keeps the note that says why it was queued', async () => {
    expect((await post('/approvals/approval-1/reject')).status).toBe(200);
    expect(mockWrites).toEqual([{ table: 'price_approvals', fields: expect.objectContaining({ status: 'rejected', reviewed_by: 'Synthetic Admin' }) }]);
    expect(mockWrites[0].fields).not.toHaveProperty('notes');
  });

  test('a note sent with it is saved', async () => {
    await post('/approvals/approval-1/reject', { notes: 'Wrong pack size' });
    expect(mockWrites[0].fields.notes).toBe('Wrong pack size');
  });
});

describe('asking for a product whose order is already out', () => {
  const refuse = () => mockCreateRestockRequest.mockRejectedValue(Object.assign(
    new Error('An automatic Synthetic Supply order (PO-77) for this product is already out'), { statusCode: 409, code: 'auto_order_live' },
  ));
  const path = `/waveguard-forecast/${PRODUCT}/restock-request`;

  test('a technician learns that an order is out, never whose or its number', async () => {
    mockSignedIn.role = 'technician';
    refuse();
    const res = await post(path, { scheduledServiceId: VISIT });
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('An order for this product is already out. Tell the office if you need it sooner.');
  });

  test('the office still sees the vendor and the order number', async () => {
    refuse();
    const res = await post(path, { requestedQuantity: 1, unit: 'oz' });
    expect(res.status).toBe(409);
    expect(res.body.error).toContain('Synthetic Supply order (PO-77)');
  });
});
