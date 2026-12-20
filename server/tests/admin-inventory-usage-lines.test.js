// Admin audit 12-19, Product usage: the list never sent a line's notes, and the
// edit form saves back what it was given, so every edit erased them. Some
// notes carry the [usage:...] tags product costing reads. A blank rate reached
// Postgres as '' and made the whole save fail.
jest.mock('../models/db', () => {
  const knex = require('knex')({ client: 'pg' });
  const state = { queries: [], answer: () => [] };
  knex.client.runner = (builder) => ({
    run: async () => {
      const { sql, bindings } = builder.toSQL();
      state.queries.push({ sql, bindings });
      return state.answer(sql, bindings);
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

async function call(method, path, req = {}) {
  const layer = router.stack.find((l) => l.route?.path === path && l.route.methods[method]);
  const res = { statusCode: 200, status: jest.fn((code) => { res.statusCode = code; return res; }), json: jest.fn((body) => { res.body = body; return res; }) };
  const next = jest.fn();
  await layer.route.stack[0].handle({ params: {}, query: {}, body: {}, techRole: 'admin', technicianId: 'admin-1', ...req }, res, next);
  expect(next).not.toHaveBeenCalled();
  return res;
}
const writes = () => db.state.queries.filter((q) => /^(update|insert)/.test(q.sql));

beforeEach(() => {
  db.state.queries = [];
  db.state.answer = (sql) => (sql.startsWith('update') ? 1 : []);
});

describe('product usage lines', () => {
  const line = { id: 'line-1', service_type: 'Lawn Care', product_id: 'prod-1', product_name: 'Synthetic Herbicide', usage_amount: '2.5000', usage_unit: 'oz', usage_per_1000sf: null, notes: 'Spring only' };

  test('the list sends each line\'s notes, so an edit can save them back', async () => {
    db.state.answer = () => [line];
    const res = await call('get', '/service-usage');
    expect(res.body.services[0].products[0]).toMatchObject({ id: 'line-1', notes: 'Spring only' });
  });

  test('a blank amount or rate is saved as none', async () => {
    const res = await call('put', '/service-usage/:id', { params: { id: 'line-1' }, body: { usageAmount: '3', usagePer1000sf: '' } });
    expect(res.body).toEqual({ success: true });
    expect(writes()).toHaveLength(1);
    expect(writes()[0].sql).toContain('"usage_per_1000sf" = ?');
    expect(writes()[0].bindings).toEqual(expect.arrayContaining([3, null]));
    expect(writes()[0].bindings).not.toContain('');
  });

  test('a save that leaves out the notes leaves them alone', async () => {
    await call('put', '/service-usage/:id', { params: { id: 'line-1' }, body: { usageAmount: '3' } });
    expect(writes()[0].sql).not.toContain('"notes"');
  });

  test('an edit never renames the service label a line is stored under', async () => {
    await call('put', '/service-usage/:id', { params: { id: 'line-1' }, body: { usageAmount: '3', serviceType: 'lawn care' } });
    expect(writes()[0].sql).not.toContain('"service_type"');
  });

  test('a line someone else removed is not reported as saved', async () => {
    db.state.answer = () => 0;
    const res = await call('put', '/service-usage/:id', { params: { id: 'line-1' }, body: { usageAmount: '3' } });
    expect(res.statusCode).toBe(404);
    expect(res.body.error).toBe('This product usage line was removed. Reload the tab.');
  });

  test.each([['put', '/service-usage/:id'], ['post', '/service-usage']])('%s refuses an amount that is not a number, with the reason', async (method, path) => {
    const res = await call(method, path, { params: { id: 'line-1' }, body: { serviceType: 'Lawn Care', productId: 'prod-1', usageAmount: 'two' } });
    expect(res.statusCode).toBe(400);
    expect(res.body.error).toBe('Amount must be a number zero or more');
    expect(writes()).toEqual([]);
  });

  test('a new line keeps the notes typed with it', async () => {
    await call('post', '/service-usage', { body: { serviceType: 'Lawn Care', productId: 'prod-1', usageAmount: 2, usageUnit: 'oz', usagePer1000sf: '', notes: 'Spring only' } });
    expect(writes()[0].sql).toContain('"notes"');
    expect(writes()[0].bindings).toContain('Spring only');
  });
});
