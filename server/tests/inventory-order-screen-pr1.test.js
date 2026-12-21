// PR 1: Inventory "Order" screen — Low now, technician asks without a visit,
// strict role isolation (zero prices/vendor leakage, tech cannot read/act on
// others' requests), duplicate-ask guard, and one in-app admin bell notice.
const mockRaiseAdminAlert = jest.fn();
const mockCloseAdminAlertKeys = jest.fn();
const mockAssertNoLiveAutoOrder = jest.fn();
const mockAssertManualActionAllowed = jest.fn();
const mockSettleRequestLedgerBells = jest.fn();
const mockOrderedQuantityFor = jest.fn();

const TECH_MATT_ID = '11111111-1111-4111-8111-111111111111';
const ADMIN_ADAM_ID = '22222222-2222-4222-8222-222222222222';
const PROD_TAURUS_ID = '33333333-3333-4333-8333-333333333333';
const PROD_CYPER_ID = '44444444-4444-4444-8444-444444444444';
const PROD_RESTRICTED_ID = '55555555-5555-4555-8555-555555555555';
const REQ_MATT_ID = '66666666-6666-4666-8666-666666666666';
const REQ_ADAM_ID = '77777777-7777-4777-8777-777777777777';

let mockAuthUser = { technicianId: TECH_MATT_ID, techRole: 'technician', name: 'Matt Smith' };

jest.mock('../models/db', () => {
  const knex = require('knex')({ client: 'pg' });
  const state = { queries: [], answer: () => [] };
  const makeRunner = (builder) => ({
    run: async () => {
      const { sql, bindings } = builder.toSQL();
      state.queries.push({ sql, bindings });
      const rows = await state.answer(sql, bindings, builder);
      return builder._method === 'first' ? (Array.isArray(rows) ? rows[0] : rows) : rows;
    },
  });
  knex.client.runner = makeRunner;
  const db = (table) => knex(table);
  db.raw = knex.raw.bind(knex);
  db.schema = { hasTable: async () => true };
  db.transaction = async (fn) => {
    const trx = (table) => knex(table);
    trx.raw = knex.raw.bind(knex);
    trx.schema = db.schema;
    trx.transaction = async (spFn) => spFn(trx);
    return fn(trx);
  };
  db.state = state;
  return db;
});

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, _res, next) => {
    req.technicianId = mockAuthUser.technicianId;
    req.techRole = mockAuthUser.techRole;
    req.technician = { id: mockAuthUser.technicianId, name: mockAuthUser.name, role: mockAuthUser.techRole };
    next();
  },
  requireTechOrAdmin: (_req, _res, next) => next(),
  requireAdmin: (req, res, next) => (
    req.techRole === 'admin' ? next() : res.status(403).json({ error: 'Admin access required' })
  ),
}));
jest.mock('../services/admin-alert-compose', () => {
  const actual = jest.requireActual('../services/admin-alert-compose');
  return {
    ...actual,
    raiseAdminAlert: (...args) => {
      // Validate every emitted alert against the real composeAdminAlert rules.
      actual.composeAdminAlert(args[1]);
      return mockRaiseAdminAlert(...args);
    },
  };
});
jest.mock('../services/admin-alert-episodes', () => ({
  closeAdminAlertKeys: (...args) => mockCloseAdminAlertKeys(...args),
}));
jest.mock('../services/procurement/order-dispatch', () => ({
  assertNoLiveAutoOrder: (...args) => mockAssertNoLiveAutoOrder(...args),
  assertManualActionAllowed: (...args) => mockAssertManualActionAllowed(...args),
  settleRequestLedgerBells: (...args) => mockSettleRequestLedgerBells(...args),
  orderedQuantityFor: (...args) => mockOrderedQuantityFor(...args),
  maybePlacedSql: () => 'false',
  isMaybePlaced: () => false,
}));

const express = require('express');
const db = require('../models/db');
const router = require('../routes/admin-inventory');
const { technicianMayReach } = require('../middleware/technician-scope');
const { buildSizeOptions, resolveOrderSelection } = require('../services/inventory-order-sizes');
const inventoryOperations = require('../services/inventory-operations');

async function callRoute(method, path, body = undefined) {
  const app = express();
  app.use(express.json());
  app.use('/admin/inventory', router);
  const server = app.listen(0);
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/admin/inventory${path}`, {
      method,
      headers: { 'Content-Type': 'application/json' },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, body: await res.json() };
  } finally {
    await new Promise((r) => server.close(r));
  }
}

beforeEach(() => {
  jest.clearAllMocks();
  db.state.queries = [];
  db.state.answer = () => [];
  mockRaiseAdminAlert.mockResolvedValue({ id: 'notif-1' });
  mockCloseAdminAlertKeys.mockResolvedValue(1);
  mockAssertNoLiveAutoOrder.mockResolvedValue(undefined);
  mockAssertManualActionAllowed.mockResolvedValue({ secondReceive: false });
  mockSettleRequestLedgerBells.mockResolvedValue(undefined);
  mockOrderedQuantityFor.mockResolvedValue(null);
  mockAuthUser = { technicianId: TECH_MATT_ID, techRole: 'technician', name: 'Matt Smith' };
});

describe('technician scope & route lockdown', () => {
  test('technician allow-list admits exact POST /restock-requests and GET /order-catalog only', () => {
    expect(technicianMayReach('POST', '/api/admin/inventory/restock-requests')).toBe(true);
    expect(technicianMayReach('GET', '/api/admin/inventory/order-catalog')).toBe(true);
    expect(technicianMayReach('POST', `/api/admin/inventory/restock-requests/${REQ_ADAM_ID}/action`)).toBe(false);
    expect(technicianMayReach('DELETE', '/api/admin/inventory/restock-requests')).toBe(false);
    expect(technicianMayReach('POST', '/api/admin/inventory/order-catalog')).toBe(false);
  });

  test('technician POST /restock-requests/:id/action returns 403 even with GATE_STAFF_DEFAULT_DENY off', async () => {
    const res = await callRoute('POST', `/restock-requests/${REQ_ADAM_ID}/action`, { action: 'cancel' });
    expect(res.status).toBe(403);
    expect(res.body.error).toMatch(/Admin access required/i);
  });

  test('old visit-scoped route still returns 403 for a technician without a visit', async () => {
    const res = await callRoute('POST', `/waveguard-forecast/${PROD_TAURUS_ID}/restock-request`, {
      requestedQuantity: 78,
      unit: 'fl_oz',
    });
    expect(res.status).toBe(403);
    expect(res.body.error).toMatch(/own visits/i);
  });
});

describe('server-owned size options & validation', () => {
  const taurus = {
    id: PROD_TAURUS_ID,
    name: 'Taurus SC',
    inventory_unit: 'fl_oz',
    container_size: '78 fl oz bottle',
  };

  test('builds deterministic pack + same-dimension unit options without vendor text', () => {
    const options = buildSizeOptions(taurus, null);
    expect(options[0]).toEqual({
      key: 'pack:78:fl_oz',
      label: 'bottle, 78 fl oz',
      unit: 'fl_oz',
      amountPerUnit: 78,
      isPack: true,
    });
    expect(options.map((o) => o.unit)).toEqual(['fl_oz', 'fl_oz', 'pt', 'qt', 'gal']);
  });

  test('returns 409 size_options_changed with fresh options when pack size changed', () => {
    let caught;
    try {
      resolveOrderSelection(taurus, null, { count: 1, sizeKey: 'pack:20:fl_oz', isAdmin: false });
    } catch (err) {
      caught = err;
    }
    expect(caught.statusCode).toBe(409);
    expect(caught.code).toBe('size_options_changed');
    expect(caught.details.sizeOptions[0].key).toBe('pack:78:fl_oz');
  });

  test('rejects invalid counts, fractional packs, and technician over-limit orders', () => {
    expect(() => resolveOrderSelection(taurus, null, { count: 0, sizeKey: 'pack:78:fl_oz', isAdmin: false })).toThrow(/positive/);
    expect(() => resolveOrderSelection(taurus, null, { count: 1.5, sizeKey: 'pack:78:fl_oz', isAdmin: false })).toThrow(/whole number/);
    expect(() => resolveOrderSelection(taurus, null, { count: 21, sizeKey: 'pack:78:fl_oz', isAdmin: false })).toThrow(/20 packs/);
    expect(() => resolveOrderSelection(taurus, null, { count: 2000, sizeKey: 'unit:fl_oz', isAdmin: false })).toThrow(/20 packs/);
    const ok = resolveOrderSelection(taurus, null, { count: 2, sizeKey: 'pack:78:fl_oz', isAdmin: false });
    expect(ok.requestedQuantity).toBe(156);
    expect(ok.unit).toBe('fl_oz');
  });
});

describe('GET /restock-requests & GET /order-catalog role isolation', () => {
  test('technician GET /restock-requests filters to own created_by even with requestId and returns zero prices', async () => {
    db.state.answer = (sql) => {
      if (sql.includes('from "product_restock_requests" as "prr"') && sql.includes('left join "products_catalog"')) {
        return [];
      }
      if (sql.includes('from "products_catalog"') && sql.includes('inventory_on_hand <= low_stock_threshold')) {
        return [{
          id: PROD_TAURUS_ID,
          name: 'Taurus SC',
          category: 'Insecticide',
          inventory_on_hand: 54.8,
          low_stock_threshold: 82,
          inventory_unit: 'fl_oz',
          container_size: '78 fl oz bottle',
          best_price: 99.99,
          best_vendor: 'Secret Vendor',
        }, {
          id: PROD_CYPER_ID,
          name: 'Cyper TC',
          category: 'Insecticide',
          inventory_on_hand: 0,
          low_stock_threshold: 21.5,
          inventory_unit: 'fl_oz',
          container_size: '1 gal',
          best_price: 55.0,
          best_vendor: 'Secret Vendor',
        }];
      }
      if (sql.includes('from "product_inventory_movements"')) {
        return [{ product_id: PROD_TAURUS_ID, last_counted_at: '2026-12-18T15:00:00.000Z' }];
      }
      if (sql.includes('from "product_restock_requests" as "prr"') && sql.includes('left join "technicians"')) {
        return [{
          id: REQ_ADAM_ID,
          product_id: PROD_CYPER_ID,
          status: 'ordered',
          source: 'admin_order_screen',
          created_by: ADMIN_ADAM_ID,
          created_by_name: 'Adam Benetti',
          creator_role: 'admin',
        }];
      }
      return [];
    };

    const res = await callRoute('GET', `/restock-requests?status=all&includeLow=1&requestId=${REQ_ADAM_ID}`);
    expect(res.status).toBe(200);
    // Queue query strictly scoped to Matt's created_by.
    const queueQuery = db.state.queries.find((q) => q.sql.includes('from "product_restock_requests" as "prr"') && q.sql.includes('left join "products_catalog"'));
    expect(queueQuery.sql).toContain('"prr"."created_by" = ?');
    expect(queueQuery.bindings).toContain(TECH_MATT_ID);

    // Low stock query strictly filtered to tech_selectable = true.
    const lowQuery = db.state.queries.find((q) => q.sql.includes('inventory_on_hand <= low_stock_threshold'));
    expect(lowQuery.sql).toContain('"tech_selectable" = ?');

    // Active request (Cyper TC) sank to bottom with "On the list" and NO request id or creator name.
    expect(res.body.lowStock.map((p) => p.name)).toEqual(['Taurus SC', 'Cyper TC']);
    expect(res.body.lowStock[1].activeRequest).toEqual({
      id: null,
      status: 'ordered',
      label: 'On the list',
      isOwn: false,
    });
    // Zero prices or vendor fields anywhere in the response.
    const serialized = JSON.stringify(res.body);
    expect(serialized).not.toContain('99.99');
    expect(serialized).not.toContain('Secret Vendor');
  });

  test('GET /order-catalog caps limit <= 15, enforces tech_selectable, and strips pricing/vendors', async () => {
    db.state.answer = (sql) => {
      if (sql.includes('from "products_catalog"')) {
        return [{
          id: PROD_TAURUS_ID,
          name: 'Taurus SC',
          category: 'Insecticide',
          inventory_on_hand: 54.8,
          low_stock_threshold: 82,
          inventory_unit: 'fl_oz',
          container_size: '78 fl oz bottle',
          best_price: 88.5,
          best_vendor: 'SiteOne',
        }];
      }
      return [];
    };

    const res = await callRoute('GET', '/order-catalog?search=taurus&limit=99999');
    expect(res.status).toBe(200);
    const catalogQuery = db.state.queries.find((q) => q.sql.includes('from "products_catalog"'));
    expect(catalogQuery.sql).toContain('"tech_selectable" = ?');
    expect(catalogQuery.bindings).toContain(15);
    expect(res.body.products).toHaveLength(1);
    expect(Object.keys(res.body.products[0]).sort()).toEqual([
      'activeRequest', 'category', 'id', 'inventoryOnHand', 'inventoryUnit',
      'lastCountedAt', 'lowStockThreshold', 'name', 'sizeOptions',
    ]);
    expect(JSON.stringify(res.body)).not.toContain('SiteOne');
    expect(JSON.stringify(res.body)).not.toContain('88.5');
  });
});

describe('POST /restock-requests create, duplicate guard, and single admin bell', () => {
  const taurusRow = {
    id: PROD_TAURUS_ID,
    name: 'Taurus SC',
    active: true,
    tech_selectable: true,
    inventory_on_hand: 54.8,
    inventory_unit: 'fl_oz',
    container_size: '78 fl oz bottle',
    best_vendor: 'SiteOne Lakewood Ranch #238',
    updated_at: '2026-12-21T12:00:00.000Z',
  };

  test('technician creates ask without visit, strips vendor from response, and fires ONE in-app admin bell', async () => {
    const savedRow = {
      id: REQ_MATT_ID,
      product_id: PROD_TAURUS_ID,
      status: 'open',
      priority: 'normal',
      requested_quantity: 78,
      unit: 'fl_oz',
      vendor: 'SiteOne Lakewood Ranch #238',
      source: 'tech_order_ask',
      created_by: TECH_MATT_ID,
      created_by_name: 'Matt Smith',
      created_at: '2026-12-21T15:00:00.000Z',
    };
    let inserted = false;
    db.state.answer = (sql) => {
      if (sql.includes('from "products_catalog"')) return [taurusRow];
      if (sql.includes('from "distributor_product_map"')) return [];
      if (sql.startsWith('insert into "product_restock_requests"')) { inserted = true; return [savedRow]; }
      if (sql.includes('from "product_restock_requests"') && sql.includes('needed_by::text')) return [savedRow];
      if (sql.includes('from "product_restock_requests"')) return inserted ? [savedRow] : [];
      return [];
    };

    // First tap creates row + fires bell once.
    const first = await callRoute('POST', '/restock-requests', {
      productId: PROD_TAURUS_ID,
      count: 1,
      sizeKey: 'pack:78:fl_oz',
    });
    expect(first.status).toBe(200);
    expect(first.body).toEqual({
      success: true,
      existing: false,
      alreadyOnList: false,
      restockRequest: {
        id: REQ_MATT_ID,
        productId: PROD_TAURUS_ID,
        productName: 'Taurus SC',
        status: 'open',
        requestedQuantity: 78,
        unit: 'fl_oz',
        createdAt: '2026-12-21T15:00:00.000Z',
      },
    });
    expect(JSON.stringify(first.body)).not.toContain('SiteOne');
    expect(mockRaiseAdminAlert).toHaveBeenCalledTimes(1);
    const [category, spec, opts] = mockRaiseAdminAlert.mock.calls[0];
    expect(category).toBe('alert');
    expect(spec.area).toBe('Inventory');
    expect(spec.severity).toBe('needs-you');
    expect(spec.link).toBe(`/admin/inventory?tab=restock&requestId=${REQ_MATT_ID}`);
    expect(opts.dedupeKey).toBe(`tech-restock-ask:${REQ_MATT_ID}`);
    expect(opts.bell).toBe(true);
    expect(opts.sms).toBeUndefined();
    expect(opts.email).toBeUndefined();

    // Second tap returns existing own request and fires NO second bell.
    const second = await callRoute('POST', '/restock-requests', {
      productId: PROD_TAURUS_ID,
      count: 1,
      sizeKey: 'pack:78:fl_oz',
    });
    expect(second.status).toBe(200);
    expect(second.body.existing).toBe(true);
    expect(second.body.alreadyOnList).toBe(false);
    expect(second.body.restockRequest.id).toBe(REQ_MATT_ID);
    expect(mockRaiseAdminAlert).toHaveBeenCalledTimes(1);
  });

  test('when admin already added a product, technician duplicate-ask returns alreadyOnList with zero row leakage and no bell', async () => {
    const adamRow = {
      id: REQ_ADAM_ID,
      product_id: PROD_TAURUS_ID,
      status: 'ordered',
      priority: 'high',
      requested_quantity: 156,
      unit: 'fl_oz',
      vendor: 'SiteOne Secret Account',
      reason: 'Private office note $404',
      source: 'admin_order_screen',
      created_by: ADMIN_ADAM_ID,
      created_by_name: 'Adam Benetti',
    };
    db.state.answer = (sql) => {
      if (sql.includes('from "products_catalog"')) return [taurusRow];
      if (sql.includes('from "distributor_product_map"')) return [];
      if (sql.includes('from "product_restock_requests"')) return [adamRow];
      return [];
    };

    const res = await callRoute('POST', '/restock-requests', {
      productId: PROD_TAURUS_ID,
      count: 1,
      sizeKey: 'pack:78:fl_oz',
    });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      success: true,
      existing: true,
      alreadyOnList: true,
      restockRequest: null,
    });
    expect(JSON.stringify(res.body)).not.toContain('SiteOne');
    expect(JSON.stringify(res.body)).not.toContain('404');
    expect(JSON.stringify(res.body)).not.toContain('Adam');
    expect(mockRaiseAdminAlert).not.toHaveBeenCalled();
  });

  test('admin POST /restock-requests creates request with ZERO admin bell notice', async () => {
    mockAuthUser = { technicianId: ADMIN_ADAM_ID, techRole: 'admin', name: 'Adam Benetti' };
    const savedRow = {
      id: REQ_ADAM_ID,
      product_id: PROD_TAURUS_ID,
      status: 'open',
      priority: 'normal',
      requested_quantity: 156,
      unit: 'fl_oz',
      source: 'admin_order_screen',
      created_by: ADMIN_ADAM_ID,
      created_by_name: 'Adam Benetti',
    };
    db.state.answer = (sql) => {
      if (sql.includes('from "products_catalog"')) return [taurusRow];
      if (sql.includes('from "distributor_product_map"')) return [];
      if (sql.startsWith('insert into "product_restock_requests"')) return [savedRow];
      if (sql.includes('from "product_restock_requests"') && sql.includes('needed_by::text')) return [savedRow];
      return [];
    };

    const res = await callRoute('POST', '/restock-requests', {
      productId: PROD_TAURUS_ID,
      count: 2,
      sizeKey: 'pack:78:fl_oz',
    });
    expect(res.status).toBe(200);
    expect(res.body.existing).toBe(false);
    expect(res.body.restockRequest.id).toBe(REQ_ADAM_ID);
    expect(mockRaiseAdminAlert).not.toHaveBeenCalled();
  });

  test('technician cannot order a non-tech_selectable product (404)', async () => {
    db.state.answer = () => [];
    const res = await callRoute('POST', '/restock-requests', {
      productId: PROD_RESTRICTED_ID,
      count: 1,
      sizeKey: 'unit:fl_oz',
    });
    expect(res.status).toBe(404);
    const prodQuery = db.state.queries.find((q) => q.sql.includes('from "products_catalog"'));
    expect(prodQuery.sql).toContain('"tech_selectable" = ?');
  });

  test('closing or marking ordered clears the tech-restock-ask bell', async () => {
    const reqRow = {
      id: REQ_MATT_ID,
      product_id: PROD_TAURUS_ID,
      status: 'open',
      unit: 'fl_oz',
      requested_quantity: 78,
      metadata: {},
      row_version: '2026-12-21T15:00:00Z',
    };
    db.state.answer = (sql) => {
      if (sql.includes('from "vendor_orders"')) return [];
      if (sql.startsWith('update "product_restock_requests"')) return [{ ...reqRow, status: 'ordered' }];
      if (sql.includes('from "product_restock_requests"')) return [reqRow];
      if (sql.includes('from "products_catalog"')) return [taurusRow];
      return [];
    };
    await inventoryOperations.updateRestockRequest(REQ_MATT_ID, { action: 'mark_ordered' }, { actorId: ADMIN_ADAM_ID });
    expect(mockCloseAdminAlertKeys).toHaveBeenCalledWith(
      expect.anything(),
      [`tech-restock-ask:${REQ_MATT_ID}`],
      'restock_request_closed',
      expect.objectContaining({ resolution: 'Request ordered' }),
    );
  });
});
