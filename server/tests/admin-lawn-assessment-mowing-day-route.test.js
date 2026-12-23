'use strict';

const http = require('node:http');
const express = require('express');

const mockTrx = {};
const mockDb = Object.assign(jest.fn(), {
  transaction: jest.fn(async (fn) => fn(mockTrx)),
});

jest.mock('../models/db', () => mockDb);
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, _res, next) => {
    req.adminUser = { id: req.headers['x-test-tech-id'] || 'tech-1', role: req.headers['x-test-role'] || 'technician' };
    req.technicianId = req.adminUser.id;
    req.userRole = req.adminUser.role;
    next();
  },
  requireAdmin: (_req, _res, next) => next(),
  requireTechOrAdmin: (_req, _res, next) => next(),
}));
jest.mock('../services/technician-visit-scope', () => ({
  isTechnicianRequest: jest.fn((req) => req.userRole === 'technician'),
  technicianServicesCustomer: jest.fn(async () => true),
  technicianCurrentVisitFilter: jest.fn((_req, q) => q),
  visitMatchesPrimaryHomeForTechAccess: jest.fn(async () => true),
  loadActiveHomesByCustomerIds: jest.fn(async () => new Map()),
}));
jest.mock('../services/tech-mowing-day-capture', () => ({
  ...jest.requireActual('../services/tech-mowing-day-capture'),
  applyTechMowingDayCaptureToPrefs: jest.fn(async () => ({ ok: true, mowingDays: ['Wed'] })),
}));

const scope = require('../services/technician-visit-scope');
const { applyTechMowingDayCaptureToPrefs } = require('../services/tech-mowing-day-capture');
const router = require('../routes/admin-lawn-assessment');

const app = express();
app.use(express.json());
app.use('/api/admin/lawn-assessment', router);

let server;
let baseUrl;

beforeAll((done) => {
  server = http.createServer(app);
  server.listen(0, '127.0.0.1', () => {
    baseUrl = `http://127.0.0.1:${server.address().port}`;
    done();
  });
});

afterAll((done) => {
  server.close(done);
});

async function postMowDay(body) {
  const res = await fetch(`${baseUrl}/api/admin/lawn-assessment/mowing-day`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

beforeEach(() => {
  jest.clearAllMocks();
  scope.technicianServicesCustomer.mockResolvedValue(true);
  applyTechMowingDayCaptureToPrefs.mockResolvedValue({ ok: true, mowingDays: ['Wed'] });
  mockTrx.first = jest.fn(async () => ({ id: 'svc-1' }));
  mockTrx.where = jest.fn(() => ({ forUpdate: () => ({ first: mockTrx.first }), first: mockTrx.first }));
  mockDb.transaction.mockImplementation(async (fn) => fn(Object.assign((table) => {
    if (table === 'scheduled_services') return { where: mockTrx.where };
    throw new Error(`Unexpected table ${table}`);
  }, { raw: jest.fn() })));
});

describe('POST /api/admin/lawn-assessment/mowing-day authz & responses', () => {
  test('denies technician who does not service the customer (404)', async () => {
    scope.technicianServicesCustomer.mockResolvedValueOnce(false);
    const res = await postMowDay({ customerId: 'cust-1', serviceId: 'svc-1', mowingDay: 'Wed' });
    expect(res.status).toBe(404);
    expect(applyTechMowingDayCaptureToPrefs).not.toHaveBeenCalled();
  });

  test('denies technician who does not own the visit (404 from assertVisitStillOwned)', async () => {
    mockTrx.first.mockResolvedValueOnce(null);
    const res = await postMowDay({ customerId: 'cust-1', serviceId: 'svc-other', mowingDay: 'Wed' });
    expect(res.status).toBe(404);
    expect(applyTechMowingDayCaptureToPrefs).not.toHaveBeenCalled();
  });

  test('saves mowingDay for owning technician and forwards 409 conflict payload cleanly', async () => {
    const okRes = await postMowDay({ customerId: 'cust-1', serviceId: 'svc-1', mowingDay: 'Wed', replacingDay: null });
    expect(okRes.status).toBe(200);
    expect(okRes.body).toEqual({ ok: true, mowingDays: ['Wed'] });

    applyTechMowingDayCaptureToPrefs.mockResolvedValueOnce({
      ok: false,
      status: 409,
      code: 'MOWING_ALREADY_SAVED',
      error: 'Mowing schedule is already saved on this customer profile',
      existingMowingDays: ['Tue'],
      hasMowingDetails: false,
    });
    const conflictRes = await postMowDay({ customerId: 'cust-1', serviceId: 'svc-1', mowingDay: 'Wed' });
    expect(conflictRes.status).toBe(409);
    expect(conflictRes.body).toMatchObject({ code: 'MOWING_ALREADY_SAVED', existingMowingDays: ['Tue'] });
  });
});
