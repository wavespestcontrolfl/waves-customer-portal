/**
 * Admin-only DB-backed Sticker Mule auto-order policy routes:
 *   GET /api/admin/inventory/auto-order-policy
 *   PUT /api/admin/inventory/auto-order-policy
 *
 * Verifies admin reads/writes, strict technician 403 block (STAFF_INVENTORY_REQUEST
 * + explicit requireAdmin), 409 optimistic revision conflict, and 400 validation errors.
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';

const mockRole = { role: 'admin', id: '11111111-1111-4111-8111-111111111111', fullAccess: true };
const mockPolicySvc = {
  readHistoryOrderPolicy: jest.fn(),
  listEligibleHistoryItems: jest.fn(),
  listActiveHistoryOrders: jest.fn(),
  saveHistoryOrderPolicy: jest.fn(),
};

jest.mock('../models/db', () => {
  const db = jest.fn();
  db.raw = jest.fn((sql) => ({ sql }));
  db.schema = { hasTable: jest.fn(async () => true) };
  db.transaction = jest.fn();
  db.fn = { now: jest.fn(() => 'NOW()') };
  return db;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/procurement/history-order-policy', () => mockPolicySvc);
jest.mock('../services/intelligence-bar/ib-access', () => ({
  ibFullAccess: () => mockRole.fullAccess === true,
  requireFullAccess: (_req, res, next) => {
    if (mockRole.fullAccess !== true) return res.status(403).json({ error: 'Owner account access required' });
    return next();
  },
}));
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, _res, next) => {
    req.technician = { id: mockRole.id, name: 'Test User', role: mockRole.role };
    req.technicianId = mockRole.id;
    req.techRole = mockRole.role;
    next();
  },
  requireTechOrAdmin: (_req, _res, next) => next(),
  requireAdmin: (req, res, next) => {
    if (req.techRole !== 'admin') return res.status(403).json({ error: 'Admin access required' });
    return next();
  },
}));

const express = require('express');
const inventoryRouter = require('../routes/admin-inventory');

async function withServer(fn) {
  const app = express();
  app.use(express.json());
  app.use('/admin/inventory', inventoryRouter);
  app.use((err, _req, res, _next) => res.status(err.status || 500).json({ error: err.message }));
  const server = app.listen(0);
  try {
    return await fn(`http://127.0.0.1:${server.address().port}`);
  } finally {
    await new Promise((r) => server.close(r));
  }
}

const DEFAULT_POLICY = {
  enabled: false,
  approvedItems: [],
  maxPerOrderCents: null,
  maxMonthlyCents: null,
  revision: 0,
  updatedAt: null,
  updatedBy: null,
  invalid: false,
};
const SAMPLE_ITEMS = [
  {
    productId: '22222222-2222-4222-8222-222222222222',
    name: 'Yard sign sticker 4x5',
    autoReorderEnabled: true,
    inventoryOnHand: 254,
    inventoryUnit: 'each',
    lowStockThreshold: 50,
    reorderQuantity: 500,
    vendorId: '33333333-3333-4333-8333-333333333333',
    vendorName: 'Sticker Mule',
    adapterKey: 'stickermule',
    vendorSku: '71046032',
    itemKey: 'stickermule:71046032',
    unitPrice: 314,
    eligible: true,
  },
];

beforeEach(() => {
  mockRole.role = 'admin';
  mockRole.fullAccess = true;
  mockPolicySvc.readHistoryOrderPolicy.mockReset().mockResolvedValue(DEFAULT_POLICY);
  mockPolicySvc.listEligibleHistoryItems.mockReset().mockResolvedValue(SAMPLE_ITEMS);
  mockPolicySvc.listActiveHistoryOrders.mockReset().mockResolvedValue({ inFlightOrders: [], outstandingOrders: [] });
  mockPolicySvc.saveHistoryOrderPolicy.mockReset();
});

describe('/api/admin/inventory/auto-order-policy', () => {
  test('admin GET returns DB policy, eligible Sticker Mule items, in-flight + outstanding orders, canEdit, and sole-buyer rule', async () => {
    const inFlight = [{ ledgerId: 'l1', requestId: 'r1', productName: 'Yard sign sticker 4x5', vendorSku: '71046032' }];
    const outstanding = [{ ledgerId: 'l2', requestId: 'r2', externalOrderNumber: 'SM-90', productName: 'Yard sign sticker 4x5', vendorSku: '71046032', uncertain: false }];
    mockPolicySvc.listActiveHistoryOrders.mockResolvedValueOnce({ inFlightOrders: inFlight, outstandingOrders: outstanding });
    await withServer(async (base) => {
      const res = await fetch(`${base}/admin/inventory/auto-order-policy`);
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body).toMatchObject({
        policy: DEFAULT_POLICY,
        items: SAMPLE_ITEMS,
        inFlightOrders: inFlight,
        outstandingOrders: outstanding,
        canEdit: true,
        soleBuyerRule: expect.stringMatching(/explicitly confirms no vendor order is open/i),
      });
    });
  });

  test('GET still returns 200 with policy, orders, and itemsLoadError when catalog lookup fails', async () => {
    mockPolicySvc.listEligibleHistoryItems.mockRejectedValueOnce(new Error('catalog timeout'));
    await withServer(async (base) => {
      const res = await fetch(`${base}/admin/inventory/auto-order-policy`);
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body).toMatchObject({
        policy: DEFAULT_POLICY,
        items: [],
        itemsLoadError: true,
        inFlightOrders: [],
        outstandingOrders: [],
        canEdit: true,
      });
    });
  });

  test('non-owner admin receives canEdit false on GET and 403 on PUT (requireFullAccess)', async () => {
    mockRole.fullAccess = false;
    await withServer(async (base) => {
      const getRes = await fetch(`${base}/admin/inventory/auto-order-policy`);
      expect(getRes.status).toBe(200);
      expect(await getRes.json()).toMatchObject({ canEdit: false });

      const putRes = await fetch(`${base}/admin/inventory/auto-order-policy`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ enabled: true, approvedItems: ['stickermule:71046032'], maxPerOrderCents: 35000, maxMonthlyCents: 60000, expectedRevision: 0 }),
      });
      expect(putRes.status).toBe(403);
    });
    expect(mockPolicySvc.saveHistoryOrderPolicy).not.toHaveBeenCalled();
  });

  test('technician is blocked (403) on both GET and PUT without invoking policy service', async () => {
    mockRole.role = 'technician';
    await withServer(async (base) => {
      const getRes = await fetch(`${base}/admin/inventory/auto-order-policy`);
      expect(getRes.status).toBe(403);
      const putRes = await fetch(`${base}/admin/inventory/auto-order-policy`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ enabled: false, approvedItems: [], maxPerOrderCents: null, maxMonthlyCents: null, expectedRevision: 0 }),
      });
      expect(putRes.status).toBe(403);
    });
    expect(mockPolicySvc.readHistoryOrderPolicy).not.toHaveBeenCalled();
    expect(mockPolicySvc.saveHistoryOrderPolicy).not.toHaveBeenCalled();
  });

  test('admin PUT passes validated fields, actorId, expectedRevision, and returns updated policy + items', async () => {
    const saved = {
      enabled: true,
      approvedItems: ['stickermule:71046032'],
      maxPerOrderCents: 35000,
      maxMonthlyCents: 60000,
      revision: 1,
      updatedAt: '2026-11-28T07:30:00.000Z',
      updatedBy: mockRole.id,
      invalid: false,
    };
    mockPolicySvc.saveHistoryOrderPolicy.mockResolvedValueOnce({ policy: saved, previous: DEFAULT_POLICY });
    await withServer(async (base) => {
      const res = await fetch(`${base}/admin/inventory/auto-order-policy`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json', 'user-agent': 'jest-test' },
        body: JSON.stringify({
          enabled: true,
          approvedItems: ['stickermule:71046032'],
          maxPerOrderCents: 35000,
          maxMonthlyCents: 60000,
          expectedRevision: 0,
        }),
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ policy: saved, items: SAMPLE_ITEMS });
    });
    expect(mockPolicySvc.saveHistoryOrderPolicy).toHaveBeenCalledWith(
      expect.anything(),
      { enabled: true, approvedItems: ['stickermule:71046032'], maxPerOrderCents: 35000, maxMonthlyCents: 60000 },
      expect.objectContaining({ actorId: mockRole.id, expectedRevision: 0, userAgent: 'jest-test' })
    );
  });

  test('admin PUT still returns 200 with committed policy when post-save catalog refresh fails', async () => {
    const saved = {
      enabled: true,
      approvedItems: ['stickermule:71046032'],
      maxPerOrderCents: 35000,
      maxMonthlyCents: 60000,
      revision: 1,
      updatedAt: '2026-11-28T07:30:00.000Z',
      updatedBy: mockRole.id,
      invalid: false,
    };
    mockPolicySvc.saveHistoryOrderPolicy.mockResolvedValueOnce({ policy: saved, previous: DEFAULT_POLICY, inFlightOrders: [] });
    mockPolicySvc.listEligibleHistoryItems.mockRejectedValueOnce(new Error('db timeout'));
    await withServer(async (base) => {
      const res = await fetch(`${base}/admin/inventory/auto-order-policy`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          enabled: true,
          approvedItems: ['stickermule:71046032'],
          maxPerOrderCents: 35000,
          maxMonthlyCents: 60000,
          expectedRevision: 0,
        }),
      });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body).toMatchObject({ policy: saved, inFlightOrders: [], itemsRefreshError: true });
      expect(body.items).toBeUndefined();
    });
  });

  test('admin PUT surfaces 409 policy_revision_conflict with currentRevision and 400 ineligible_item with ineligibleItems', async () => {
    const conflictErr = Object.assign(new Error('Auto-order settings changed in another session'), {
      statusCode: 409,
      code: 'policy_revision_conflict',
      currentRevision: 4,
    });
    mockPolicySvc.saveHistoryOrderPolicy.mockRejectedValueOnce(conflictErr);
    await withServer(async (base) => {
      const res = await fetch(`${base}/admin/inventory/auto-order-policy`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ enabled: false, approvedItems: [], expectedRevision: 1 }),
      });
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({
        error: 'Auto-order settings changed in another session',
        code: 'policy_revision_conflict',
        currentRevision: 4,
      });
    });

    const badItemErr = Object.assign(new Error('Cannot enable auto-reorder for ineligible item'), {
      statusCode: 400,
      code: 'ineligible_item',
      ineligibleItems: ['stickermule:999'],
    });
    mockPolicySvc.saveHistoryOrderPolicy.mockRejectedValueOnce(badItemErr);
    await withServer(async (base) => {
      const res = await fetch(`${base}/admin/inventory/auto-order-policy`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ enabled: true, approvedItems: ['stickermule:999'], maxPerOrderCents: 35000, maxMonthlyCents: 60000, expectedRevision: 4 }),
      });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({
        error: 'Cannot enable auto-reorder for ineligible item',
        code: 'ineligible_item',
        ineligibleItems: ['stickermule:999'],
      });
    });
  });
});
