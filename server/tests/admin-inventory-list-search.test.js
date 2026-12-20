// Admin audit 12-19: the Products search covers what the row shows, so it can
// replace the category dropdown. SKU and vendor are the owner's fields: a search
// must not let a technician infer either one (technician visibility audit A17).
jest.mock('../models/db', () => {
  const knex = require('knex')({ client: 'pg' });
  const state = { queries: [] };
  knex.client.runner = (builder) => ({
    run: async () => {
      const { sql, bindings } = builder.toSQL();
      state.queries.push({ sql, bindings });
      const rows = sql.includes('count(*) as "count"') ? [{ count: 0 }] : [];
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

async function search(query, techRole) {
  db.state.queries = [];
  const layer = router.stack.find((l) => l.route?.path === '/' && l.route.methods.get);
  const res = { json: jest.fn((body) => { res.body = body; return res; }) };
  const next = jest.fn();
  await layer.route.stack[0].handle({ query, params: {}, techRole }, res, next);
  expect(next).not.toHaveBeenCalled();
  const [list, count] = db.state.queries.filter((q) => q.sql.includes('from "products_catalog"'));
  return { list, count, body: res.body };
}
const OWNER_COLUMNS = ['"sku"', 'vendors', 'vendor_sku'];

describe('GET / product search', () => {
  test('a technician\'s search reads the shown fields and never the SKU or the vendor, in the rows or the count', async () => {
    const { list, count } = await search({ search: 'arena' }, 'technician');
    for (const column of ['name', 'active_ingredient', 'category', 'subcategory', 'formulation', 'moa_group', 'epa_reg_number']) {
      expect(list.sql).toContain(`"${column}" ilike ?`);
    }
    for (const query of [list, count]) {
      expect(query.sql).toContain('"tech_selectable" = ?');
      for (const column of OWNER_COLUMNS) expect(query.sql).not.toContain(column);
    }
  });

  test('an admin\'s search also reads the SKU and the vendor', async () => {
    const { list, count } = await search({ search: 'arena' }, 'admin');
    for (const query of [list, count]) for (const column of OWNER_COLUMNS) expect(query.sql).toContain(column);
  });

  test('a blank search adds no condition', async () => {
    const { list } = await search({ search: '  ' }, 'admin');
    expect(list.sql).not.toContain('ilike');
  });

  test('the reply carries the rows and their total; the header counts come from GET /stats', async () => {
    const { body } = await search({}, 'technician');
    expect(Object.keys(body).sort()).toEqual(['products', 'total']);
  });
});
