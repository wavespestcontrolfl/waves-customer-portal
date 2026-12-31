const express = require('express');
const http = require('http');

jest.mock('../models/db', () => jest.fn());
// One truck: a delivery is saved for whoever it names (truck-split.db.test.js has two).
jest.mock('../services/truck-split', () => ({ ...jest.requireActual('../services/truck-split'), deliveredTo: async (technicianId) => technicianId }));
jest.mock('../services/audit-log', () => ({
  recordAuditEvent: jest.fn().mockResolvedValue({ ok: true }),
}));

const {
  matchSupplyStoreTechnician,
  resolveSiteOneTechnician,
} = require('../services/purchase-receipts/siteone-tech-attribution');
const { readParsedInvoice } = require('../services/email/invoice-processor');
const { readSiteOneInvoice } = require('../services/purchase-receipts/siteone-invoices');
const { readSiteOneProductUse } = require('../services/tech-scorecard-siteone-use');
const {
  adjustStock,
  attributeMovementTechnician,
  recordGarageTechTransfer,
} = require('../services/inventory-operations');
const { recordAuditEvent } = require('../services/audit-log');

const TECH_ADAM = '11111111-1111-4111-8111-111111111111';
const TECH_TWO = '22222222-2222-4222-8222-222222222222';
const TECH_INACTIVE = '33333333-3333-4333-8333-333333333333';
const PROD_TAURUS = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const MOV_RESTOCK = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const MOV_USAGE = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const MOV_TRANSFER = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

function makeBuilder(rows) {
  const chain = {
    where: jest.fn(() => chain),
    orWhere: jest.fn(() => chain),
    whereRaw: jest.fn(() => chain),
    orWhereRaw: jest.fn(() => chain),
    whereNotNull: jest.fn(() => chain),
    whereIn: jest.fn(() => chain),
    leftJoin: jest.fn(() => chain),
    forUpdate: jest.fn(() => chain),
    select: jest.fn(() => Promise.resolve(rows)),
    first: jest.fn(() => Promise.resolve(rows[0] || null)),
    update: jest.fn((patch) => ({
      returning: jest.fn(() => Promise.resolve(rows[0] ? [{ ...rows[0], ...patch }] : [])),
    })),
    insert: jest.fn((row) => ({
      returning: jest.fn(() => Promise.resolve([{ id: MOV_TRANSFER, ...row }])),
    })),
  };
  return chain;
}

describe('siteone-tech-attribution (PR 2A)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('matchSupplyStoreTechnician (pure)', () => {
    const techs = [
      { id: TECH_ADAM, name: 'Sample Owner', supply_store: 'SiteOne Lakewood Ranch #238', employment_status: 'active', active: true },
      { id: TECH_TWO, name: 'Sample Tech', supply_store: 'SiteOne Sarasota', employment_status: 'active', active: true },
      { id: TECH_INACTIVE, name: 'Former Tech', supply_store: 'SiteOne Sarasota #412', employment_status: 'inactive', active: false },
    ];

    test('matches unique active tech by store number', () => {
      expect(matchSupplyStoreTechnician(techs, { branchNumber: '238' })).toBe(TECH_ADAM);
      expect(matchSupplyStoreTechnician(techs, { branchName: 'SiteOne Branch #238' })).toBe(TECH_ADAM);
    });

    test('matches unique active tech by branch/city name and ignores inactive techs', () => {
      expect(matchSupplyStoreTechnician(techs, { branchName: 'SiteOne Landscape Supply - Sarasota' })).toBe(TECH_TWO);
      expect(matchSupplyStoreTechnician(techs, { branchName: '  LAKEWOOD RANCH  ' })).toBe(TECH_ADAM);
    });

    test('fails closed (null) on ambiguous matches across two active techs', () => {
      const colliding = [
        ...techs,
        { id: '44444444-4444-4444-8444-444444444444', name: 'Other Tech', supply_store: 'Sarasota Branch', employment_status: 'active', active: true },
      ];
      expect(matchSupplyStoreTechnician(colliding, { branchName: 'SiteOne Sarasota' })).toBeNull();
    });

    test('fails closed (null) when another active tech without a store number shares the branch city', () => {
      const mixed = [
        { id: TECH_ADAM, name: 'Tech A', supply_store: 'Sarasota #412', employment_status: 'active', active: true },
        { id: TECH_TWO, name: 'Tech B', supply_store: 'SiteOne Sarasota', employment_status: 'active', active: true },
      ];
      expect(matchSupplyStoreTechnician(mixed, { branchName: 'SiteOne Sarasota #412', branchNumber: '412' })).toBeNull();
    });

    test('returns null on missing or generic-only branch text', () => {
      expect(matchSupplyStoreTechnician(techs, {})).toBeNull();
      expect(matchSupplyStoreTechnician(techs, { branchName: 'SiteOne Landscape Supply, LLC' })).toBeNull();
    });
  });

  describe('resolveSiteOneTechnician (DB priority: PO then branch)', () => {
    test('prefers unique active technician linked via PO over branch match', async () => {
      const conn = jest.fn((table) => {
        if (table === 'vendor_orders as vo') {
          return makeBuilder([{
            product_id: PROD_TAURUS,
            request_payload: { poNumber: 'WAVES-1234ABCD', technicianId: TECH_TWO },
            evidence: null,
            request_metadata: null,
          }]);
        }
        if (table === 'product_restock_requests as r') return makeBuilder([]);
        if (table === 'technicians') return makeBuilder([{ id: TECH_TWO }]);
        return makeBuilder([]);
      });
      const resolved = await resolveSiteOneTechnician(
        { purchaseOrder: 'WAVES-1234ABCD', branchName: 'Lakewood Ranch #238', productId: PROD_TAURUS },
        conn,
      );
      expect(resolved).toBe(TECH_TWO);
    });

    test('on a PO shared by the office and a technician, each product goes to whoever asked for it', async () => {
      const conn = jest.fn((table) => (table === 'vendor_orders as vo'
        ? makeBuilder([
          { product_id: PROD_TAURUS, request_payload: { poNumber: 'WAVES-1234ABCD' }, evidence: null, request_metadata: null },
          { product_id: 'office-and-tech', request_payload: { poNumber: 'WAVES-1234ABCD' }, evidence: null, request_metadata: { technicianId: TECH_TWO } },
        ])
        : makeBuilder(table === 'technicians' ? [{ id: TECH_TWO, name: 'Sample Tech', supply_store: 'Sarasota', employment_status: 'active', active: true }] : [])));
      const whose = (productId) => resolveSiteOneTechnician({ purchaseOrder: 'WAVES-1234ABCD', branchName: 'Sarasota', productId }, conn);
      expect([await whose(PROD_TAURUS), await whose('office-and-tech')]).toEqual([null, TECH_TWO]);
    });

    test('falls back to unique supply_store branch match when PO has no technician', async () => {
      const conn = jest.fn((table) => {
        if (table === 'vendor_orders as vo') return makeBuilder([]);
        if (table === 'product_restock_requests as r') return makeBuilder([]);
        if (table === 'technicians') {
          return makeBuilder([
            { id: TECH_ADAM, name: 'Sample Owner', supply_store: 'Lakewood Ranch #238', employment_status: 'active', active: true },
            { id: TECH_TWO, name: 'Sample Tech', supply_store: 'Sarasota', employment_status: 'active', active: true },
          ]);
        }
        return makeBuilder([]);
      });
      const resolved = await resolveSiteOneTechnician(
        { purchaseOrder: 'COUNTER-99', branchName: 'SiteOne Sarasota', productId: PROD_TAURUS },
        conn,
      );
      expect(resolved).toBe(TECH_TWO);
    });
  });

  describe('invoice-processor & siteone-invoices branch parsing', () => {
    test('readParsedInvoice normalizes branch_name and branch_number without degrading older invoices', () => {
      const withoutBranch = readParsedInvoice({
        invoice_number: '173647130-001',
        total: 120.5,
        line_items: [{ description: 'Taurus SC 78 fl oz UOM:EA', quantity: 1, unit_price: 120.5, total: 120.5 }],
      });
      expect(withoutBranch.degraded).toBe(false);
      expect(withoutBranch.invoice.branch_name).toBeNull();
      expect(withoutBranch.invoice.branch_number).toBeNull();

      const withBranch = readParsedInvoice({
        invoice_number: '173647130-002',
        total: 120.5,
        branch_name: '  SiteOne Sarasota  ',
        branch_number: 412,
        line_items: [{ description: 'Taurus SC 78 fl oz UOM:EA', quantity: 1, unit_price: 120.5, total: 120.5 }],
      });
      expect(withBranch.degraded).toBe(false);
      expect(withBranch.invoice.branch_name).toBe('SiteOne Sarasota');
      expect(withBranch.invoice.branch_number).toBe('412');

      const placeholders = readParsedInvoice({
        invoice_number: '173647130-003',
        total: 10,
        branch_name: 'N/A',
        branch_number: 'unknown',
        line_items: [],
      });
      expect(placeholders.degraded).toBe(false);
      expect(placeholders.invoice.branch_name).toBeNull();
      expect(placeholders.invoice.branch_number).toBeNull();
    });

    test('readSiteOneInvoice surfaces branchName and branchNumber from extracted_data', async () => {
      const conn = jest.fn(() => makeBuilder([{
        extracted_data: {
          invoice_number: '173647130-001',
          subtotal: 80,
          tax: 0,
          total: 80,
          purchase_order: 'WAVES-AAAABBBB',
          branch_name: 'SiteOne Sarasota',
          branch_number: '412',
          line_items: [{ description: 'Taurus SC 78 fl oz Bottle UOM:EA', quantity: 1, unit_price: 80, total: 80, uom: 'EA' }],
        },
      }]));
      const parsed = await readSiteOneInvoice(
        { id: 'email-1', subject: 'SiteOne Confirmation : Invoice #173647130-001', received_at: new Date().toISOString() },
        Date.now(),
        conn,
      );
      expect(parsed.problem).toBeNull();
      expect(parsed.purchaseOrder).toBe('WAVES-AAAABBBB');
      expect(parsed.branchName).toBe('SiteOne Sarasota');
      expect(parsed.branchNumber).toBe('412');
    });
  });

  describe('inventory-operations: adjustStock technicianId, manual attribution & garage transfers', () => {
    test('adjustStock writes technician_id on product_inventory_movements when provided', async () => {
      const insertedRows = [];
      const productRow = { id: PROD_TAURUS, name: 'Taurus SC', inventory_on_hand: 10, inventory_unit: 'fl oz', updated_at: new Date(), row_version: '2027-01-01' };
      const trx = jest.fn((table) => {
        if (table === 'products_catalog') {
          return {
            where: jest.fn(() => ({
              select: jest.fn(() => ({
                forUpdate: jest.fn(() => ({ first: jest.fn().mockResolvedValue(productRow) })),
              })),
              forUpdate: jest.fn(() => ({ first: jest.fn().mockResolvedValue(productRow) })),
              update: jest.fn((patch) => ({
                returning: jest.fn().mockResolvedValue([{ ...productRow, ...patch }]),
              })),
              first: jest.fn().mockResolvedValue({ ...productRow, inventory_on_hand: 88 }),
            })),
          };
        }
        if (table === 'product_inventory_movements') {
          return {
            insert: jest.fn((row) => {
              insertedRows.push(row);
              return { returning: jest.fn().mockResolvedValue([{ id: MOV_RESTOCK, ...row }]) };
            }),
          };
        }
        return makeBuilder([]);
      });
      trx.raw = jest.fn(() => 'row_version');
      trx.transaction = jest.fn(async (cb) => cb(trx));

      const res = await adjustStock(
        PROD_TAURUS,
        { movementType: 'restock', quantity: 78, unit: 'fl oz' },
        { source: 'siteone_invoice', technicianId: TECH_TWO, trx },
      );
      expect(res.success).toBe(true);
      expect(insertedRows[0].technician_id).toBe(TECH_TWO);
    });

    test('attributeMovementTechnician updates only restock movement technician_id with zero stock change', async () => {
      let updatedPatch = null;
      const catalogUpdated = jest.fn();
      const trx = jest.fn((table) => {
        if (table === 'products_catalog') {
          return { whereIn: () => ({ forUpdate: () => ({ select: async () => [{ id: PROD_TAURUS }] }) }), where: () => ({ update: catalogUpdated }), update: catalogUpdated };
        }
        if (table === 'product_inventory_movements') {
          return {
            where: jest.fn(() => ({
              select: jest.fn(),
              forUpdate: jest.fn(() => ({
                first: jest.fn().mockResolvedValue({
                  id: MOV_RESTOCK,
                  product_id: PROD_TAURUS,
                  movement_type: 'restock',
                  technician_id: null,
                }),
              })),
              update: jest.fn((patch) => {
                updatedPatch = patch;
                return {
                  returning: jest.fn().mockResolvedValue([{
                    id: MOV_RESTOCK,
                    product_id: PROD_TAURUS,
                    movement_type: 'restock',
                    ...patch,
                  }]),
                };
              }),
            })),
          };
        }
        if (table === 'technicians') return makeBuilder([{ id: TECH_TWO }]);
        return makeBuilder([]);
      });

      const assigned = await attributeMovementTechnician(MOV_RESTOCK, TECH_TWO, { actorId: TECH_ADAM, trx });
      expect(assigned.success).toBe(true);
      expect(updatedPatch).toEqual({ technician_id: TECH_TWO });
      expect(catalogUpdated).not.toHaveBeenCalled();
      expect(recordAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
        action: 'inventory.movement_technician_attributed',
        resource_id: MOV_RESTOCK,
      }));

      // Clearing to null succeeds cleanly
      const cleared = await attributeMovementTechnician(MOV_RESTOCK, null, { actorId: TECH_ADAM, trx });
      expect(cleared.movement.technician_id).toBeNull();
    });

    test('attributeMovementTechnician refuses non-restock movements and bad UUIDs', async () => {
      await expect(attributeMovementTechnician('not-a-uuid', TECH_TWO)).rejects.toMatchObject({ statusCode: 400 });
      await expect(attributeMovementTechnician(MOV_RESTOCK, 'bad-tech')).rejects.toMatchObject({ statusCode: 400 });

      const trx = jest.fn(() => ({
        whereIn: () => ({ forUpdate: () => ({ select: async () => [] }) }),
        where: jest.fn(() => ({
          select: jest.fn(),
          forUpdate: jest.fn(() => ({
            first: jest.fn().mockResolvedValue({ id: MOV_USAGE, movement_type: 'usage', product_id: PROD_TAURUS }),
          })),
        })),
      }));
      await expect(attributeMovementTechnician(MOV_USAGE, TECH_TWO, { trx })).rejects.toMatchObject({
        statusCode: 400,
        code: 'invalid_movement_type',
      });
    });

    test('recordGarageTechTransfer records net-zero-stock tech_transfer with unit conversion', async () => {
      const inserted = [];
      const catalogUpdated = jest.fn();
      const productRow = { id: PROD_TAURUS, name: 'Taurus SC', inventory_on_hand: 200, inventory_unit: 'fl oz', row_version: '2027-01-01' };
      const trx = jest.fn((table) => {
        if (table === 'products_catalog') {
          return {
            where: jest.fn(() => ({
              select: jest.fn(() => ({
                forUpdate: jest.fn(() => ({ first: jest.fn().mockResolvedValue(productRow) })),
              })),
              forUpdate: jest.fn(() => ({ first: jest.fn().mockResolvedValue(productRow) })),
              update: catalogUpdated,
            })),
          };
        }
        if (table === 'technicians') {
          return {
            where: jest.fn(({ id }) => ({
              first: jest.fn().mockResolvedValue(
                id === TECH_TWO
                  ? { id: TECH_TWO, name: 'Sample Tech', employment_status: 'active', active: true }
                  : { id: TECH_ADAM, name: 'Sample Owner', employment_status: 'active', active: true },
              ),
            })),
          };
        }
        if (table === 'product_inventory_movements') {
          return {
            insert: jest.fn((row) => {
              inserted.push(row);
              return { returning: jest.fn().mockResolvedValue([{ id: MOV_TRANSFER, ...row }]) };
            }),
          };
        }
        return makeBuilder([]);
      });
      trx.raw = jest.fn(() => 'row_version');

      const res = await recordGarageTechTransfer(
        PROD_TAURUS,
        { toTechnicianId: TECH_TWO, fromTechnicianId: TECH_ADAM, quantity: 1, unit: 'gal', note: 'Garage handoff' },
        { actorId: TECH_ADAM, trx },
      );

      expect(res.success).toBe(true);
      expect(catalogUpdated).not.toHaveBeenCalled();
      expect(inserted[0]).toMatchObject({
        product_id: PROD_TAURUS,
        technician_id: TECH_TWO,
        movement_type: 'tech_transfer',
        quantity: 128,
        unit: 'fl oz',
        stock_before: 200,
        stock_after: 200,
        metadata: expect.objectContaining({
          source: 'garage_transfer',
          fromTechnicianId: TECH_ADAM,
          enteredQuantity: 1,
          enteredUnit: 'gal',
        }),
      });
      expect(recordAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
        action: 'inventory.garage_tech_transfer',
      }));
    });

    test('recordGarageTechTransfer rejects self-transfer and non-positive quantity', async () => {
      await expect(recordGarageTechTransfer(PROD_TAURUS, {
        toTechnicianId: TECH_TWO,
        fromTechnicianId: TECH_TWO,
        quantity: 10,
        unit: 'fl oz',
      })).rejects.toMatchObject({ statusCode: 400, code: 'same_technician' });

      await expect(recordGarageTechTransfer(PROD_TAURUS, {
        toTechnicianId: TECH_TWO,
        quantity: 0,
        unit: 'fl oz',
      })).rejects.toMatchObject({ statusCode: 400 });
    });
  });

  describe('tech-scorecard-siteone-use garage transfer integration', () => {
    function buildConnForProductUse(buyRows) {
      let call = 0;
      return {
        raw: jest.fn(async () => {
          call += 1;
          if (call === 1) {
            return {
              rows: [{
                id: 'sr-1',
                visit_key: 'visit-1',
                customer_id: 'cust-1',
                service_type: 'Quarterly Pest Control',
                service_key_snapshot: 'quarterly_pest',
                service_date: '2027-02-10',
                scheduled_service_id: 'ss-1',
                recurring_ongoing: true,
                home_sqft: 2000,
                lot_sqft: 0,
                bed_sqft: 0,
              }],
            };
          }
          if (call === 2) {
            return {
              rows: [{
                service_type: 'Quarterly Pest Control',
                product_id: PROD_TAURUS,
                product_name: 'Taurus SC',
                inventory_unit: 'fl oz',
                cost_per_unit: 1.5,
                cost_unit: 'fl oz',
                usage_amount: 10,
                usage_unit: 'fl oz',
                usage_per_1000sf: null,
                notes: null,
              }],
            };
          }
          return { rows: buyRows };
        }),
      };
    }

    test('scores incoming garage transfers cleanly when net volume matches protocol', async () => {
      const conn = buildConnForProductUse([
        { product_id: PROD_TAURUS, unit: 'fl oz', bought_qty: '10', buy_count: 1 },
      ]);
      const res = await readSiteOneProductUse(TECH_TWO, { from: '2027-01-01', to: '2027-03-31' }, {}, conn);
      expect(res.status).toBe('scored');
      expect(res.score).toBe(100);
      expect(conn.raw.mock.calls[2][0]).toContain("m.movement_type = 'tech_transfer'");
      expect(conn.raw.mock.calls[2][0]).toContain("m.metadata->>'source' = 'garage_transfer'");
    });

    test('floors negative net transfer volume at 0 and treats zero-net pass-through as low_volume', async () => {
      const conn = buildConnForProductUse([
        { product_id: PROD_TAURUS, unit: 'fl oz', bought_qty: '-20', buy_count: 1 },
      ]);
      const res = await readSiteOneProductUse(TECH_ADAM, { from: '2027-01-01', to: '2027-03-31' }, {}, conn);
      expect(res.status).toBe('low_volume');
      expect(res.reason).toBe('no_attributed_buys');
      expect(res.products[0].actualQty).toBe(0);
    });
  });

  describe('admin-inventory route auth (admin-only)', () => {
    async function requestRoute({ role, method, path, body }) {
      let server;
      try {
        jest.resetModules();
        jest.doMock('../middleware/admin-auth', () => ({
          adminAuthenticate: (req, _res, next) => {
            req.technicianId = role === 'admin' ? TECH_ADAM : TECH_TWO;
            req.user = { id: req.technicianId, role };
            req.technician = { id: req.technicianId, role };
            req.adminRole = role;
            next();
          },
          requireTechOrAdmin: (_req, _res, next) => next(),
          requireAdmin: (req, res, next) => (req.user?.role === 'admin' ? next() : res.status(403).json({ error: 'Admin access required' })),
        }));
        jest.doMock('../services/inventory-operations', () => ({
          attributeMovementTechnician: jest.fn().mockResolvedValue({ success: true, movement: { id: MOV_RESTOCK, technician_id: TECH_TWO } }),
        }));
        jest.doMock('../services/truck-split-changes', () => ({
          moveBetweenTrucks: jest.fn().mockResolvedValue({ success: true, product: { id: PROD_TAURUS, name: 'Taurus SC' }, movement: { id: MOV_TRANSFER } }),
        }));
        const router = require('../routes/admin-inventory');
        const app = express();
        app.use(express.json());
        app.use('/api/admin/inventory', router);
        server = app.listen(0);
        const port = server.address().port;
        return await new Promise((resolve, reject) => {
          const payload = JSON.stringify(body || {});
          const req = http.request({
            hostname: '127.0.0.1',
            port,
            path: `/api/admin/inventory${path}`,
            method,
            headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) },
          }, (res) => {
            let data = '';
            res.on('data', (chunk) => { data += chunk; });
            res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(data || '{}') }));
          });
          req.on('error', reject);
          req.write(payload);
          req.end();
        });
      } finally {
        if (server) await new Promise((r) => server.close(r));
        jest.dontMock('../middleware/admin-auth');
        jest.dontMock('../services/inventory-operations');
      }
    }

    test('denies technician with 403 on movement attribution and garage transfer routes', async () => {
      const r1 = await requestRoute({
        role: 'technician',
        method: 'PATCH',
        path: `/movements/${MOV_RESTOCK}/technician`,
        body: { technicianId: TECH_TWO },
      });
      expect(r1.status).toBe(403);

      const r2 = await requestRoute({
        role: 'technician',
        method: 'POST',
        path: `/${PROD_TAURUS}/tech-transfer`,
        body: { toTechnicianId: TECH_TWO, quantity: 10, unit: 'fl oz' },
      });
      expect(r2.status).toBe(403);
    });

    test('allows admin on both movement attribution and garage transfer routes', async () => {
      const r1 = await requestRoute({
        role: 'admin',
        method: 'PATCH',
        path: `/movements/${MOV_RESTOCK}/technician`,
        body: { technicianId: TECH_TWO },
      });
      expect(r1.status).toBe(200);
      expect(r1.body.success).toBe(true);

      const r2 = await requestRoute({
        role: 'admin',
        method: 'POST',
        path: `/${PROD_TAURUS}/tech-transfer`,
        body: { toTechnicianId: TECH_TWO, fromTechnicianId: TECH_ADAM, quantity: 10, unit: 'fl oz' },
      });
      expect(r2.status).toBe(200);
      expect(r2.body.success).toBe(true);
    });
  });
});
