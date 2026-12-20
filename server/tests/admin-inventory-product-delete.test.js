// Admin audit 12-19: DELETE /admin/inventory/:id dropped a product's stock
// history and unlinked its service records (those foreign keys cascade or set
// null), and it wiped the vendor prices first, even when the delete then failed.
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
  db.transaction = jest.fn(async (work) => work(db));
  db.state = state;
  return db;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: jest.fn(), requireTechOrAdmin: jest.fn(), requireAdmin: jest.fn(),
}));

const db = require('../models/db');
const router = require('../routes/admin-inventory');

const PRODUCT = { id: 'prod-1', name: 'Synthetic Herbicide' };
const deletes = () => db.state.queries.filter((q) => q.sql.startsWith('delete from'));

async function deleteProduct() {
  const layer = router.stack.find((l) => l.route?.path === '/:id' && l.route.methods.delete);
  const res = { statusCode: 200, status: jest.fn((code) => { res.statusCode = code; return res; }), json: jest.fn((body) => { res.body = body; return res; }) };
  const next = jest.fn();
  await layer.route.stack[0].handle({ params: { id: PRODUCT.id }, techRole: 'admin' }, res, next);
  return { res, next };
}

// `records` names the tables that hold a row for this product.
function answerWith(records, { product = PRODUCT, onDelete = () => 1 } = {}) {
  db.state.answer = (sql) => {
    if (sql.startsWith('delete from "products_catalog"')) return onDelete();
    if (sql.includes('from "products_catalog"')) return product ? [product] : [];
    return records.some((table) => sql.includes(`from "${table}"`)) ? [{ id: 'record-1' }] : [];
  };
}

beforeEach(() => {
  db.state.queries = [];
  db.transaction.mockClear();
});

describe('DELETE /admin/inventory/:id', () => {
  test.each([
    [['product_inventory_movements'], 'stock movements'],
    [['service_products'], 'service records'],
    [['service_product_usage', 'product_restock_requests'], 'product usage lines and restock requests'],
    [['service_products', 'lawn_protocol_product_actuals', 'property_nutrient_ledger'], 'service records'],
  ])('a product with records in %p is refused by name, and nothing is deleted', async (tables, reason) => {
    answerWith(tables);
    const { res, next } = await deleteProduct();
    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(409);
    expect(res.body.error).toBe(`Synthetic Herbicide has ${reason}. Deleting it would lose them, so it was not deleted.`);
    expect(deletes()).toEqual([]);
  });

  test('a product with no records is deleted once, in one transaction that holds its row', async () => {
    answerWith([]);
    const { res, next } = await deleteProduct();
    expect(next).not.toHaveBeenCalled();
    expect(res.body).toEqual({ success: true });
    expect(db.transaction).toHaveBeenCalledTimes(1);
    expect(db.state.queries[0].sql).toContain('for update');
    expect(deletes().map((q) => q.sql)).toEqual(['delete from "products_catalog" where "id" = ?']);
  });

  test('a record the database itself protects gives a reason, not a server error', async () => {
    answerWith([], { onDelete: () => { throw Object.assign(new Error('violates foreign key constraint'), { code: '23503' }); } });
    const { res, next } = await deleteProduct();
    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(409);
    expect(res.body.error).toBe('Other saved records use this product, so it was not deleted.');
  });

  test('any other failure still reaches the error handler', async () => {
    const failure = new Error('connection lost');
    answerWith([], { onDelete: () => { throw failure; } });
    const { next } = await deleteProduct();
    expect(next).toHaveBeenCalledWith(failure);
  });

  test('an unknown product is a 404', async () => {
    answerWith([], { product: null });
    const { res } = await deleteProduct();
    expect(res.statusCode).toBe(404);
    expect(deletes()).toEqual([]);
  });
});
