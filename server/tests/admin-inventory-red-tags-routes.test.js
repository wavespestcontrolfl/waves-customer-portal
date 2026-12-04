/**
 * Route-level authorization tests for Red-Tag Two-Bin endpoints mounted on
 * server/routes/admin-inventory.js:
 *   GET   /api/admin/inventory/red-tags
 *   GET   /api/admin/inventory/red-tags/code/:code
 *   POST  /api/admin/inventory/red-tags/code/:code/pull
 *   POST  /api/admin/inventory/red-tags               (admin only)
 *   PATCH /api/admin/inventory/red-tags/:id           (admin only)
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';

const mockRole = { role: 'technician', id: '11111111-1111-4111-8111-111111111111' };
const mockRedTags = {
  listRedTags: jest.fn(),
  getRedTagByCode: jest.fn(),
  pullRedTag: jest.fn(),
  createRedTag: jest.fn(),
  updateRedTag: jest.fn(),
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
jest.mock('../services/procurement/red-tags', () => mockRedTags);
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, _res, next) => {
    req.technician = { id: mockRole.id, name: 'Test Tech', role: mockRole.role };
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
  app.use((err, _req, res, _next) => res.status(err.statusCode || err.status || 500).json({ error: err.message }));
  const server = app.listen(0);
  try {
    return await fn(`http://127.0.0.1:${server.address().port}`);
  } finally {
    await new Promise((r) => server.close(r));
  }
}

describe('admin-inventory red-tags route auth', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockRole.role = 'technician';
  });

  test('technician is blocked with 403 on admin create/update and non-POST pull methods', async () => {
    await withServer(async (base) => {
      const createRes = await fetch(`${base}/admin/inventory/red-tags`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tagCode: 'T2-CROSSCHECK-1' }),
      });
      expect(createRes.status).toBe(403);
      expect(mockRedTags.createRedTag).not.toHaveBeenCalled();

      const patchRes = await fetch(`${base}/admin/inventory/red-tags/55555555-5555-4555-8555-555555555555`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ rearm: true }),
      });
      expect(patchRes.status).toBe(403);
      expect(mockRedTags.updateRedTag).not.toHaveBeenCalled();

      const delPullRes = await fetch(`${base}/admin/inventory/red-tags/code/T2-CROSSCHECK-1/pull`, {
        method: 'DELETE',
      });
      expect(delPullRes.status).toBe(403);
      expect(mockRedTags.pullRedTag).not.toHaveBeenCalled();
    });
  });

  test('technician reaches list, code lookup, and POST pull with actor forwarded', async () => {
    mockRedTags.listRedTags.mockResolvedValueOnce([{ id: '1', tagCode: 'T2-CROSSCHECK-1' }]);
    mockRedTags.getRedTagByCode.mockResolvedValueOnce({ tag: { id: '1', tagCode: 'T2-CROSSCHECK-1' }, cooldownActive: false });
    mockRedTags.pullRedTag.mockResolvedValueOnce({ status: 'pulled', alreadyQueued: false, tag: { id: '1', state: 'pulled' } });

    await withServer(async (base) => {
      const listRes = await fetch(`${base}/admin/inventory/red-tags`);
      expect(listRes.status).toBe(200);
      expect(mockRedTags.listRedTags).toHaveBeenCalledWith(expect.objectContaining({
        actor: expect.objectContaining({ techRole: 'technician', technicianId: mockRole.id }),
      }));

      const getRes = await fetch(`${base}/admin/inventory/red-tags/code/T2-CROSSCHECK-1`);
      expect(getRes.status).toBe(200);
      expect(mockRedTags.getRedTagByCode).toHaveBeenCalledWith(expect.objectContaining({ tagCode: 'T2-CROSSCHECK-1' }));

      const pullRes = await fetch(`${base}/admin/inventory/red-tags/code/T2-CROSSCHECK-1/pull`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ confirmCooldown: true }),
      });
      expect(pullRes.status).toBe(200);
      expect(mockRedTags.pullRedTag).toHaveBeenCalledWith(expect.objectContaining({
        tagCode: 'T2-CROSSCHECK-1',
        confirmCooldown: true,
      }));

      mockRedTags.pullRedTag.mockResolvedValueOnce({ status: 'needs_cooldown_confirm', needsCooldownConfirm: true });
      const stringFalseRes = await fetch(`${base}/admin/inventory/red-tags/code/T2-CROSSCHECK-1/pull`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ confirmCooldown: 'false' }),
      });
      expect(stringFalseRes.status).toBe(200);
      expect(mockRedTags.pullRedTag).toHaveBeenLastCalledWith(expect.objectContaining({
        tagCode: 'T2-CROSSCHECK-1',
        confirmCooldown: false,
      }));
    });
  });

  test('admin reaches create (201) and update/rearm (200)', async () => {
    mockRole.role = 'admin';
    mockRedTags.createRedTag.mockResolvedValueOnce({ id: '1', tagCode: 'T2-CROSSCHECK-1' });
    mockRedTags.updateRedTag.mockResolvedValueOnce({ id: '1', state: 'on_bottle' });

    await withServer(async (base) => {
      const createRes = await fetch(`${base}/admin/inventory/red-tags`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tagCode: 'T2-CROSSCHECK-1' }),
      });
      expect(createRes.status).toBe(201);

      const patchRes = await fetch(`${base}/admin/inventory/red-tags/55555555-5555-4555-8555-555555555555`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ rearm: true }),
      });
      expect(patchRes.status).toBe(200);
    });
  });

  test('projectTechRestockRequest redacts cross-truck red-tag metadata and vendor details', () => {
    const projected = inventoryRouter._test.projectTechRestockRequest({
      id: 'req-1',
      product_id: 'prod-1',
      red_tag_id: 'tag-1',
      status: 'open',
      priority: 'normal',
      requested_quantity: 1,
      unit: 'gal',
      current_stock: 2,
      vendor: 'SiteOne',
      reason: 'Red-tag spare container opened — restock queued',
      source: 'red_tag',
      created_by: 'tech-other',
      created_by_name: 'Other Tech',
      metadata: { tagCode: 'T1-CROSSCHECK-1', branchLabel: 'SiteOne #9', maxUnitPriceCents: 3500 },
      created_at: '2026-12-03T15:00:00Z',
      updated_at: '2026-12-03T15:00:00Z',
    });
    expect(projected).toEqual({
      id: 'req-1',
      product_id: 'prod-1',
      status: 'open',
      priority: 'normal',
      requested_quantity: 1,
      unit: 'gal',
      current_stock: 2,
      reason: 'Red-tag spare container opened — restock queued',
      source: 'red_tag',
      created_at: '2026-12-03T15:00:00Z',
      updated_at: '2026-12-03T15:00:00Z',
    });
    expect(projected.metadata).toBeUndefined();
    expect(projected.vendor).toBeUndefined();
    expect(projected.red_tag_id).toBeUndefined();
    expect(projected.created_by_name).toBeUndefined();
  });
});
