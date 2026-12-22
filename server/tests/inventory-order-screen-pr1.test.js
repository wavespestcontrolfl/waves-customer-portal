// The Inventory "Order" screen's server half: the size a product is bought in, the usual products, technician asks
// with and without a visit, strict role isolation (no price or vendor for a technician, who cannot read or act on
// others' requests), the duplicate-ask guard, and one in-app admin bell per ask.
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

jest.mock('../services/technician-visit-scope', () => ({
  ...jest.requireActual('../services/technician-visit-scope'),
  technicianCurrentVisitFilter: () => ({ first: async () => ({ id: 'own-visit' }) }),
}));
jest.mock('../services/job-card', () => ({ standardOrderFor: async () => ({ name: 'Taurus SC', unit: 'fl_oz', quantity: 78 }) }));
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
const { buildOrderSize, orderAmountText, resolveOrderSelection } = require('../services/inventory-order-sizes');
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

  test('the visit card\'s route still refuses a technician who names no visit', async () => {
    const res = await callRoute('POST', `/waveguard-forecast/${PROD_TAURUS_ID}/restock-request`, { requestedQuantity: 78, unit: 'fl_oz' });
    expect(res.status).toBe(403);
    expect(res.body.error).toMatch(/own visits/i);
  });
});

describe('the size a product is bought in', () => {
  const taurus = { id: PROD_TAURUS_ID, name: 'Taurus SC', inventory_unit: 'fl_oz', container_size: '78 fl oz bottle' };

  test.each([
    ['its container', taurus, { key: 'pack:78:fl_oz', label: '78 fl oz', unit: 'fl_oz', amountPerUnit: 78, isPack: true }],
    ['a container in another unit of the same kind', { inventory_unit: 'gal', container_size: '1 qt' }, { key: 'pack:0.25:gal', label: '1 qt', unit: 'gal', amountPerUnit: 0.25, isPack: true }],
    ['a pack counted in pieces', { inventory_unit: 'each', container_size: '25 sachets' }, { key: 'pack:25:each', label: 'pack of 25', unit: 'each', amountPerUnit: 25, isPack: true }],
    ['grams written "gm"', { inventory_unit: 'g', container_size: '25 gm' }, { key: 'pack:25:g', label: '25 g', unit: 'g', amountPerUnit: 25, isPack: true }],
    ['one piece, or its stock unit when no container is on file', { inventory_unit: 'each', container_size: '1 station' }, { key: 'unit:each', label: 'each', unit: 'each', amountPerUnit: 1, isPack: false }],
  ])('is %s', (_name, product, size) => {
    expect(buildOrderSize(product)).toEqual(size);
  });

  // Codex #10227 r1: a guessed "each" would save a count that later measured use cannot be compared with.
  test.each([null, '', '  ', 'barrel'])('is unknown without a usable stock unit (%p), and the ask is refused', (unit) => {
    const product = { ...taurus, inventory_unit: unit };
    expect(buildOrderSize(product)).toBeNull();
    expect(() => resolveOrderSelection(product, null, { count: 1, sizeKey: 'unit:each' })).toThrow(expect.objectContaining({ statusCode: 409, code: 'order_unit_unsupported' }));
  });

  test('a size that changed since the phone loaded is refused with the current one', () => {
    expect(() => resolveOrderSelection(taurus, '20 fl oz', { count: 1, sizeKey: 'pack:78:fl_oz' })).toThrow(expect.objectContaining({
      statusCode: 409, code: 'order_size_changed', details: { orderSize: expect.objectContaining({ key: 'pack:20:fl_oz', label: '20 fl oz' }) },
    }));
  });

  test('whole containers only, at most 20 for a technician', () => {
    const pick = (count, isAdmin = false) => resolveOrderSelection(taurus, null, { count, sizeKey: 'pack:78:fl_oz', isAdmin });
    expect(pick(2)).toEqual({ requestedQuantity: 156, unit: 'fl_oz' });
    expect(pick(21, true).requestedQuantity).toBe(1638);
    for (const count of [0, -1, 1.5, 21, '2', null]) expect(() => pick(count)).toThrow(/from 1 to 20/);
  });

  test('an amount reads in containers when it is whole ones, else as it is', () => {
    expect(orderAmountText(156, 'fl_oz', taurus)).toBe('2 \u00d7 78 fl oz');
    expect(orderAmountText('1', 'gal', { inventory_unit: 'fl_oz', container_size: '1 gal' })).toBe('1 \u00d7 1 gal');
    expect(orderAmountText(12, 'fl_oz', taurus)).toBe('12 fl oz');
    expect(orderAmountText(4, 'each', { inventory_unit: 'each', container_size: '1 station' })).toBe('4 each');
    expect(orderAmountText(null, 'fl_oz', taurus)).toBeNull();
  });
});

describe('GET /restock-requests & GET /order-catalog role isolation', () => {
  const row = (rest) => ({ id: PROD_TAURUS_ID, name: 'Taurus SC', inventory_on_hand: 54.8, low_stock_threshold: 82, inventory_unit: 'fl_oz',
    container_size: '78 fl oz bottle', best_price: 99.99, best_vendor: 'Secret Vendor', ...rest });

  test('a technician reads only their own requests, and the usual products carry no price, vendor or other person', async () => {
    db.state.answer = (sql) => {
      if (sql.includes('"recent"')) return [row(), row({ id: PROD_CYPER_ID, name: 'Cyper TC long catalog name', display_name: 'Cyper TC', inventory_on_hand: 90 })];
      if (sql.startsWith('select "product_id", "status"')) return [{ product_id: PROD_CYPER_ID, status: 'open', source: 'admin_order_screen', created_by: ADMIN_ADAM_ID, created_by_name: 'Adam Office' }];
      return [];
    };
    const res = await callRoute('GET', `/restock-requests?status=all&includeUsual=1&requestId=${REQ_ADAM_ID}`);
    expect(res.status).toBe(200);
    const queueQuery = db.state.queries.find((q) => q.sql.includes('from "product_restock_requests" as "prr"'));
    expect(queueQuery.sql).toContain('"prr"."created_by" = ?');
    expect(queueQuery.bindings).toContain(TECH_MATT_ID);
    const usualQuery = db.state.queries.find((q) => q.sql.includes('"recent"'));
    expect(usualQuery.sql).toContain('"pc"."tech_selectable" = ?');
    // Buying history leads; a low count alone brings in only what a visit used lately.
    expect(usualQuery.sql).toContain('(recent.buys >= 2 or (recent.uses > 0 and pc.inventory_on_hand <= pc.low_stock_threshold))');
    expect(usualQuery.sql).toMatch(/order by "recent"\."buys" desc, "recent"\."uses" desc/);
    expect(res.body.usual).toEqual([
      { id: PROD_TAURUS_ID, name: 'Taurus SC', inventoryOnHand: 54.8, inventoryUnit: 'fl_oz', low: true, orderSize: expect.objectContaining({ key: 'pack:78:fl_oz' }), onList: null },
      { id: PROD_CYPER_ID, name: 'Cyper TC', inventoryOnHand: 90, inventoryUnit: 'fl_oz', low: false, orderSize: expect.objectContaining({ key: 'pack:78:fl_oz' }), onList: 'On the list' },
    ]);
    expect(JSON.stringify(res.body)).not.toMatch(/99\.99|Secret Vendor|Adam/);

    // The office has the list itself right above, so what is on it does not show a second time.
    mockAuthUser = { technicianId: ADMIN_ADAM_ID, techRole: 'admin', name: 'Adam' };
    const office = await callRoute('GET', '/restock-requests?includeUsual=1');
    expect(office.body.usual.map((product) => product.name)).toEqual(['Taurus SC']);
  });

  test.each([
    ['technician', 'open', TECH_MATT_ID, 'Asked'],
    ['technician', 'ordered', ADMIN_ADAM_ID, 'Bought'],
    ['admin', 'open', TECH_MATT_ID, 'Asked by Matt'],
    ['admin', 'ordered', TECH_MATT_ID, 'Bought'],
  ])('search for a %s: a product with a request that is %s says why it cannot be added', async (role, status, createdBy, onList) => {
    mockAuthUser = { technicianId: role === 'admin' ? ADMIN_ADAM_ID : TECH_MATT_ID, techRole: role, name: 'Someone' };
    db.state.answer = (sql) => {
      if (sql.includes('from "products_catalog" as "pc"')) return [row()];
      if (sql.startsWith('select "product_id", "status"')) return [{ product_id: PROD_TAURUS_ID, status, source: 'tech_order_ask', created_by: createdBy, created_by_name: 'Matt Smith' }];
      return [];
    };
    const res = await callRoute('GET', '/order-catalog?search=taurus%20sc');
    expect(res.status).toBe(200);
    const query = db.state.queries.find((q) => q.sql.includes('from "products_catalog" as "pc"'));
    expect(query.sql.includes('"pc"."tech_selectable" = ?')).toBe(role === 'technician');
    expect(query.bindings.filter((b) => b === '%taurus%')).toHaveLength(5);
    expect(query.bindings.filter((b) => b === '%sc%')).toHaveLength(5);
    expect(Object.keys(res.body.products[0]).sort()).toEqual(['id', 'inventoryOnHand', 'inventoryUnit', 'low', 'name', 'onList', 'orderSize']);
    expect(res.body.products[0].onList).toBe(onList);
  });

  test('one product by id, for the Order button on a schedule card: a technician gets orderable products only', async () => {
    mockAuthUser = { technicianId: TECH_MATT_ID, techRole: 'technician', name: 'Matt' };
    db.state.answer = (sql) => (sql.includes('from "products_catalog" as "pc"') ? [row()] : []);
    const res = await callRoute('GET', `/order-catalog?productId=${PROD_TAURUS_ID}`);
    expect(res.status).toBe(200);
    expect(res.body.products.map((product) => product.id)).toEqual([PROD_TAURUS_ID]);
    const query = db.state.queries.find((q) => q.sql.includes('from "products_catalog" as "pc"'));
    expect(query.sql).toContain('"pc"."tech_selectable" = ?');
    expect(query.bindings).toContain(PROD_TAURUS_ID);
    expect((await callRoute('GET', '/order-catalog?productId=nope')).status).toBe(400);
  });

  test('the schedule stock lists are marked with what is on the Order list, in one read', async () => {
    const { stampOnList } = require('../services/inventory-restock-queue');
    db.state.answer = () => [{ product_id: PROD_TAURUS_ID, status: 'open', source: 'tech_order_ask', created_by: ADMIN_ADAM_ID, created_by_name: 'Adam' }];
    const visits = [{ stock: [{ productId: PROD_TAURUS_ID }] }, { stock: [{ productId: PROD_TAURUS_ID }, { productId: REQ_MATT_ID }] }, {}];
    const before = db.state.queries.length;
    await stampOnList(visits, { isAdmin: false, actorId: TECH_MATT_ID });
    expect(visits.map((visit) => visit.stock?.map((product) => product.onList))).toEqual([['On the list'], ['On the list', null], undefined]);
    expect(db.state.queries.length - before).toBe(1);
  });

  test('the office list says how much in containers and when it was bought', async () => {
    mockAuthUser = { technicianId: ADMIN_ADAM_ID, techRole: 'admin', name: 'Adam' };
    db.state.answer = (sql) => (sql.includes('from "product_restock_requests" as "prr"') ? [{
      id: REQ_MATT_ID, product_id: PROD_TAURUS_ID, product_name: 'Taurus SC long catalog name', short_name: 'Taurus SC', container_size: '78 fl oz bottle', inventory_unit: 'fl_oz',
      status: 'ordered', requested_quantity: '156.0000', unit: 'fl_oz', metadata: { lastManualAction: { action: 'mark_ordered', recordedAt: '2026-12-21T18:00:00.000Z' } },
    }] : []);
    const res = await callRoute('GET', '/restock-requests?status=active');
    expect(res.body.requests[0]).toMatchObject({ shortName: 'Taurus SC', amountText: '2 \u00d7 78 fl oz', boughtAt: '2026-12-21T18:00:00.000Z' });
    expect(res.body.usual).toBeUndefined();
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

  test('an ask from a visit joins the same list with one office bell, and the reply holds no office detail', async () => {
    const saved = { id: REQ_MATT_ID, product_id: PROD_TAURUS_ID, status: 'open', priority: 'high', requested_quantity: 78, unit: 'fl_oz',
      vendor: 'SiteOne Secret Account', source: 'tech_order_ask', created_by: TECH_MATT_ID, created_by_name: 'Matt Smith' };
    db.state.answer = (sql) => {
      if (sql.includes('from "products_catalog"')) return [taurusRow];
      if (sql.startsWith('insert into "product_restock_requests"') || sql.includes('needed_by::text')) return [saved];
      return [];
    };
    const res = await callRoute('POST', `/waveguard-forecast/${PROD_TAURUS_ID}/restock-request`, {
      scheduledServiceId: REQ_ADAM_ID, requestedQuantity: 78, unit: 'fl_oz',
    });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ success: true, existing: false, restockRequest: { id: REQ_MATT_ID, productName: 'Taurus SC' } });
    expect(JSON.stringify(res.body)).not.toContain('SiteOne');
    const insert = db.state.queries.find((q) => q.sql.startsWith('insert into "product_restock_requests"'));
    expect(insert.bindings).toContain('tech_order_ask');
    expect(mockRaiseAdminAlert).toHaveBeenCalledTimes(1);
    expect(mockRaiseAdminAlert.mock.calls[0][1]).toMatchObject({ action: 'Matt asked for Taurus SC', why: 'Matt asked for 1 \u00d7 78 fl oz of Taurus SC.' });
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
      created_at: '2026-12-21T14:00:00Z',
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
