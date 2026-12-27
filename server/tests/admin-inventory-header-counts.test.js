// Inventory header counts (metrics audit 2026-11-01): each card counts with the
// same rule as the list it opens, and a count the server cannot read is null
// (never a zero).
// Queries are built by real knex (pg dialect); a fake runner records the SQL and
// answers each table from the test.
jest.mock('../models/db', () => {
  const knex = require('knex')({ client: 'pg' });
  const state = { queries: [], answer: () => [] };
  knex.client.runner = (builder) => ({
    run: async () => {
      const { sql, bindings } = builder.toSQL();
      state.queries.push({ sql, bindings });
      const rows = await state.answer(sql, bindings);
      return builder._method === 'first' ? rows[0] : rows;
    },
  });
  const db = (table) => knex(table);
  db.raw = knex.raw.bind(knex);
  db.schema = { hasTable: async () => true };
  db.state = state;
  return db;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: jest.fn(), requireTechOrAdmin: jest.fn(), requireAdmin: jest.fn(),
}));

const db = require('../models/db');
const router = require('../routes/admin-inventory');
const { MISSING_DOCUMENTS_SQL } = require('../services/product-missing-documents');
const { listRestockRequests } = require('../services/inventory-restock-queue');

function handler(method, path) {
  const layer = router.stack.find((l) => l.route?.path === path && l.route.methods[method]);
  return layer.route.stack[0].handle;
}

async function call(method, path, req = {}) {
  const res = { statusCode: 200 };
  res.status = jest.fn((code) => { res.statusCode = code; return res; });
  res.json = jest.fn((body) => { res.body = body; return res; });
  const next = jest.fn();
  await handler(method, path)({ query: {}, params: {}, techRole: 'admin', ...req }, res, next);
  return { res, next };
}

const fromTable = (sql, table) => sql.includes(`from "${table}"`);
let failing;

beforeEach(() => {
  db.state.queries = [];
  failing = new Set();
  db.state.answer = (sql) => {
    for (const table of failing) if (fromTable(sql, table)) throw new Error(`synthetic ${table} read failure`);
    if (fromTable(sql, 'products_catalog') && sql.includes('total_products')) {
      return [{ total_products: 3, priced: 1, needs_price: 2, in_stock: 2, low_stock: 0, missing_documents: 1, avg_price: 10 }];
    }
    if (fromTable(sql, 'price_approval_events')) return [{ count: '3' }];
    if (fromTable(sql, 'price_approvals')) return [{ pending: 4, approved: 1, rejected: 0 }];
    if (fromTable(sql, 'product_restock_requests')) return [{ count: 5 }];
    if (sql.includes('count(*)')) return [{ count: 0 }];
    return [];
  };
});

describe('GET /stats', () => {
  test('reports every count it read', async () => {
    const { res, next } = await call('get', '/stats');
    expect(next).not.toHaveBeenCalled();
    expect(res.body).toMatchObject({
      products: { total: 3, priced: 1, needsPrice: 2, inStock: 2, lowStock: 0, missingDocuments: 1 },
      approvals: { pending: 7, approved: 1, rejected: 0 }, // 4 approvals and 3 vendor price updates
      restockRequests: { open: 5 },
    });
  });

  test.each([
    ['price_approvals', { approvals: null }],
    ['price_approval_events', { approvals: null }],
    ['product_restock_requests', { restockRequests: { open: null } }],
  ])('a failed %s read is null (unknown), never a zero', async (table, expected) => {
    failing.add(table);
    const { res, next } = await call('get', '/stats');
    expect(next).not.toHaveBeenCalled();
    expect(res.body).toMatchObject({ products: { total: 3 }, ...expected });
  });

  test('a technician gets null restock when its read fails, too', async () => {
    failing.add('product_restock_requests');
    const { res } = await call('get', '/stats', { techRole: 'technician' });
    expect(res.body).toMatchObject({ approvals: null, restockRequests: { open: null } });
  });

  test('a technician\'s product counts cover only the products a technician can list', async () => {
    await call('get', '/stats', { techRole: 'technician' });
    const counted = () => db.state.queries.find((q) => fromTable(q.sql, 'products_catalog'));
    expect(counted().sql).toContain('where "tech_selectable" = ?');
    expect(counted().bindings).toContain(true);

    db.state.queries = [];
    await call('get', '/stats');
    expect(counted().sql).not.toContain('tech_selectable');
  });

  test('the Restock badge counts the active queue, including a received request whose order landed after the receipt', async () => {
    await call('get', '/stats');
    const badge = db.state.queries.find((q) => fromTable(q.sql, 'product_restock_requests'));
    expect(badge.sql).toContain('count(distinct "prr"."id")');
    expect(badge.sql).toContain('landedAfterReceive');

    db.state.queries = [];
    await listRestockRequests({ status: 'active' });
    const list = db.state.queries.find((q) => fromTable(q.sql, 'product_restock_requests'));
    const where = (sql, end) => sql.slice(sql.indexOf(' where '), sql.indexOf(end));
    expect(where(badge.sql, ' limit ')).toBe(where(list.sql, ' order by '));
  });
});

describe('GET / (product list)', () => {
  test.each([
    ['in', 'in_stock', 'admin', 'inventory_on_hand > 0'],
    ['in', 'in_stock', 'technician', 'inventory_on_hand > 0'],
    ['low', 'low_stock', 'admin', 'inventory_on_hand <= low_stock_threshold'],
    ['low', 'low_stock', 'technician', 'inventory_on_hand <= low_stock_threshold'],
  ])('stock=%s lists what %s counts for a %s: %s', async (stock, column, techRole, rule) => {
    await call('get', '/stats', { techRole });
    const stats = db.state.queries.find((q) => fromTable(q.sql, 'products_catalog'));
    expect(stats.sql).toContain(`${rule}) as ${column}`);

    db.state.queries = [];
    const { next } = await call('get', '/', { techRole, query: { stock, page: '1', limit: '50' } });
    expect(next).not.toHaveBeenCalled();
    const reads = db.state.queries.filter((q) => fromTable(q.sql, 'products_catalog'));
    expect(reads).toHaveLength(2);
    for (const { sql } of reads) expect(sql).toContain(rule);
  });

  test.each(['admin', 'technician'])('the Missing Documents list and count use one rule for a %s', async (techRole) => {
    const { res } = await call('get', '/stats', { techRole });
    expect(res.body.products.missingDocuments).toBe(1);
    const stats = db.state.queries.find((q) => fromTable(q.sql, 'products_catalog'));
    expect(stats.sql).toContain(`${MISSING_DOCUMENTS_SQL}) as missing_documents`);

    db.state.queries = [];
    await call('get', '/', { techRole, query: { stock: 'missing_documents', page: '1', limit: '50' } });
    const reads = db.state.queries.filter((q) => fromTable(q.sql, 'products_catalog'));
    expect(reads).toHaveLength(2);
    for (const { sql } of reads) expect(sql).toContain(MISSING_DOCUMENTS_SQL);
  });

  test('the Priced list uses the Priced card\'s rule: a product flagged for review is not listed even with an old price', async () => {
    const { next } = await call('get', '/', { query: { needsPricing: 'false', page: '1', limit: '50' } });
    expect(next).not.toHaveBeenCalled();
    const list = db.state.queries.find((q) => q.sql.startsWith('select * from "products_catalog"') && q.sql.includes(' limit '));
    expect(list.sql).toContain('where "needs_pricing" = ?');
    expect(list.bindings).toContain(false);
    expect(list.sql).not.toContain('best_price');
  });
});
