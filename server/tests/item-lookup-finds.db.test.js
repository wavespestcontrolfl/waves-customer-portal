// "Find the rest" for a new item: what the office Mac finds is shown, and never becomes a price, a cost or a product.
const { randomUUID } = require('crypto');
const express = require('express');

jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, _res, next) => { req.techRole = global.findsRole; req.technicianId = null; next(); },
  requireTechOrAdmin: (_req, _res, next) => next(),
  requireAdmin: (req, res, next) => (req.techRole === 'admin' ? next() : res.status(403).json({ error: 'Admin access required' })),
}));

const SKIP = !process.env.DATABASE_URL;

(SKIP ? describe.skip : describe)('item finds', () => {
  const tag = `finds${randomUUID().slice(0, 8)}`;
  const name = `Taurus SC ${tag}`;
  let db; let server; let finds;
  const call = async (method, path, body) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/inventory${path}`, { method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };
  const ask = async (body = {}) => (await call('POST', '/item-finds', { kind: 'product', name, size: '78 oz', registration: '53883-279', ...body })).body;
  const read = async (id) => (await call('GET', `/item-finds/${id}`)).body;
  const cheap = { stores: [{ store: 'Synthetic', status: 'found', offer: { priceUsd: 0.01, deliveredUsd: 0.01 } }], best: 'Synthetic' };
  const web = { facts: [{ kind: 'photo_page', value: 'Page', url: 'https://m.example/', namesItem: 'yes', priceUsd: null }], dropped: 0 };
  const run = (deps = {}) => finds.runWaiting({ findOnWeb: async () => web, searchStores: async () => cheap, vendors: [], ...deps });

  beforeAll(() => {
    db = require('../models/db');
    finds = require('../services/item-lookup-finds');
    const app = express();
    app.use(express.json());
    app.use('/inventory', require('../routes/admin-inventory'));
    app.use((err, _req, res, _next) => res.status(err.statusCode || 500).json({ error: err.message }));
    server = app.listen(0);
  });
  beforeEach(() => { global.findsRole = 'admin'; });
  afterEach(() => db('item_lookups').where('name', 'like', `%${tag}%`).del());
  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
    await db.destroy();
  });

  test('a request waits, is answered once, and changes no price, cost, product or approval', async () => {
    // Every table a price could reach, whole.
    const money = async () => JSON.stringify(await Promise.all(['products_catalog', 'vendor_pricing', 'price_snapshots', 'price_approvals', 'price_approval_events', 'equipment']
      .map(async (table) => (await db.raw('SELECT md5(coalesce(string_agg(t::text, \'|\' ORDER BY t::text), \'\')) AS sum FROM ?? t', [table])).rows[0].sum)));
    const before = await money();
    const { id, status } = await ask();
    expect(status).toBe('waiting');
    expect(await read(id)).toEqual({ id, status: 'waiting' });
    const searchStores = jest.fn(async () => cheap);
    expect(await run({ searchStores })).toEqual({ done: 1, failed: 0 });
    expect(searchStores).toHaveBeenCalledWith({ name, epaReg: '53883-279', quantity: '78 oz' }, []);
    expect(await read(id)).toMatchObject({ status: 'done', size: '78 oz', web, stores: cheap });
    expect(await run()).toEqual({ done: 0, failed: 0 });
    expect(await money()).toBe(before);
  });

  test('two runners never take the same request', async () => {
    await ask(); await ask();
    const results = await Promise.all([run(), run()]);
    expect(results.reduce((sum, { done }) => sum + done, 0)).toBe(2);
  });

  test('one half that fails says so and the other still shows; both failing reads as failed', async () => {
    const down = async () => { throw new Error('synthetic outage'); };
    const first = await ask();
    await run({ searchStores: down });
    expect(await read(first.id)).toMatchObject({ status: 'done', web, stores: null });
    const second = await ask();
    expect(await run({ searchStores: down, findOnWeb: down })).toEqual({ done: 0, failed: 1 });
    expect(await read(second.id)).toEqual({ id: second.id, status: 'failed', error: 'The lookup did not finish.' });
  });

  test.each([['waiting', 'did not pick this up'], ['working', 'stopped before it finished']])('one left %s for ten minutes reads as failed and is not run later', async (state, says) => {
    const { id } = await ask();
    await db('item_lookups').where({ id }).update({ find_status: state, find_changed_at: new Date(Date.now() - 11 * 60 * 1000) });
    expect(await read(id)).toMatchObject({ status: 'failed', error: expect.stringContaining(says) });
    expect(await run()).toEqual({ done: 0, failed: 0 });
  });

  test('a tool is not looked for in the pesticide stores', async () => {
    const searchStores = jest.fn();
    const { id } = await ask({ kind: 'equipment', name: `Echo PB-2520 ${tag}` });
    await run({ searchStores });
    expect(searchStores).not.toHaveBeenCalled();
    expect(await read(id)).toMatchObject({ status: 'done', stores: { stores: [], best: null } });
  });

  test('a technician can neither ask nor read; a bad request is refused', async () => {
    const { id } = await ask();
    for (const body of [{ kind: 'x' }, { name: ' ' }, { name: 'x'.repeat(151) }, { size: 'x'.repeat(41) }, { registration: '1-2-3' }]) {
      expect((await call('POST', '/item-finds', { kind: 'product', name, ...body })).status).toBe(400);
    }
    expect((await call('GET', '/item-finds/nope')).status).toBe(404);
    global.findsRole = 'technician';
    expect((await call('POST', '/item-finds', { kind: 'product', name })).status).toBe(403);
    expect((await call('GET', `/item-finds/${id}`)).status).toBe(403);
  });
});
