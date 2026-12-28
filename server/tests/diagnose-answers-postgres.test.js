// Approving a Diagnose answer through PostgreSQL: the owner's login only, the words he read, and a line that changed waits again.
// Needs a migrated database (the Database suite in CI). Every fixture rolls back.
const SKIP = !process.env.DATABASE_URL;
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';
let mockPg;
const mockViewer = {};
jest.mock('../models/db', () => {
  const db = (...args) => mockPg(...args);
  for (const name of ['raw', 'transaction', 'queryBuilder', 'ref']) db[name] = (...args) => mockPg[name](...args);
  for (const name of ['schema', 'fn']) Object.defineProperty(db, name, { get: () => mockPg[name] });
  return db;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, _res, next) => { Object.assign(req, { techRole: mockViewer.role, technicianId: null, technician: { email: mockViewer.email } }); next(); },
  requireTechOrAdmin: (_req, _res, next) => next(),
  requireAdmin: (req, res, next) => (req.techRole === 'admin' ? next() : res.status(403).json({ error: 'Admin only' })),
}));

const express = require('express');
const knex = require('knex');

const OWNER = { role: 'admin', email: 'contact@wavespestcontrol.com' };
const describeDb = SKIP ? describe.skip : describe;
jest.setTimeout(60000);

describeDb('Diagnose answers (PostgreSQL)', () => {
  let database;
  let server;
  beforeAll(async () => {
    const url = new URL(process.env.DATABASE_URL);
    const privateQa = /^\/waves_qa_[a-f0-9]{32}$/.test(url.pathname);
    const ciTest = process.env.CI === 'true' && ['localhost', '127.0.0.1'].includes(url.hostname) && url.pathname === '/waves_test';
    if (!privateQa && !ciTest) throw new Error('Use a verified, task-private QA database or the isolated CI database');
    database = knex({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 4 } });
    const app = express().use(express.json()).use('/p', require('../routes/admin-protocols'));
    app.use((err, _req, res, _next) => res.status(err.statusCode || 500).json({ error: err.message }));
    server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  });
  beforeEach(async () => { mockPg = await database.transaction(); Object.assign(mockViewer, OWNER); });
  afterEach(() => mockPg.rollback());
  afterAll(async () => { await new Promise((resolve) => { server.close(resolve); }); await database.destroy(); });

  const send = async (method = 'GET', path = '', body) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/p/diagnose-answers${path}`, { method, headers: { 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };
  const ghost = async () => (await send()).body.answers.find(({ slug }) => slug === 'ghost-ant');

  test('nothing is approved at first; the owner approves the line he read and can take it back', async () => {
    const { answers } = (await send()).body;
    expect(answers.filter(({ approved }) => approved)).toEqual([]);
    const { hash } = await ghost();
    expect((await send('POST', '/ghost-ant/approve', { hash })).status).toBe(200);
    expect((await send('POST', '/ghost-ant/approve', { hash })).status).toBe(200);
    expect((await ghost()).approved).toBe(true);
    expect((await send('DELETE', '/ghost-ant/approve')).status).toBe(200);
    expect((await ghost()).approved).toBe(false);
  });

  test('the closeout suggests CimeXa for bed bugs only when technicians may use it', async () => {
    const row = { name: 'CimeXa Insecticide Dust', category: 'insecticide', active: true, epa_reg_number: '73079-12' };
    const suggested = async () => {
      const res = await fetch(`http://127.0.0.1:${server.address().port}/p/completion-actions?serviceType=${encodeURIComponent('Bed Bug Treatment')}`);
      return JSON.stringify(await res.json()).includes(id);
    };
    await mockPg('products_catalog').where({ name: row.name }).update({ active: false });
    const [{ id }] = await mockPg('products_catalog').insert({ ...row, tech_selectable: false }).returning('id');
    expect(await suggested()).toBe(false);
    await mockPg('products_catalog').where({ id }).update({ tech_selectable: true });
    expect(await suggested()).toBe(true);
  });

  test('the tank picker leaves out a product hidden from technicians for them, and the office has it', async () => {
    const { listProducts } = require('../services/product-mix-rules');
    const [{ id }] = await mockPg('products_catalog').insert({ name: 'Zz hidden bait', category: 'insecticide', active: true, tech_selectable: false }).returning('id');
    const has = async (isAdmin) => (await listProducts({ isAdmin })).some((product) => product.id === id);
    expect([await has(false), await has(true)]).toEqual([false, true]);
  });

  test('of two rows with one name, the one with the checked label counts; two of those, neither', async () => {
    await mockPg('products_catalog').where({ name: 'Advion Ant Bait Gel' }).update({ active: false });
    const add = (epa) => mockPg('products_catalog').insert({ name: 'Advion Ant Bait Gel', category: 'insecticide', active: true, tech_selectable: true, epa_reg_number: epa }).returning('id');
    const [{ id }] = await add('100-1498');
    await add('999-1');
    expect((await ghost()).use.products).toEqual([{ id, name: 'Advion Ant Bait Gel', ready: true }]);
    await add('100-1498');
    expect((await ghost()).use.products).toEqual([{ id: null, name: 'Advion Ant Bait Gel', ready: false }]);
  });

  test('a lawn line carries what each grass changes, from the lawn rules', async () => {
    const { answers } = (await send()).body;
    const grass = (slug) => answers.find((one) => one.slug === slug).use.grass.join(' ');
    expect(grass('doveweed')).toMatch(/Not on Bahia\..*Not on carpetgrass\./);
    expect(grass('large-patch')).toContain('every 30 days on Bermuda');
    expect(grass('ghost-ant')).toBe('');
  });

  test('a better product with no stock unit goes on the Order list by its name, and says when it is there', async () => {
    const { answersFor } = require('../services/diagnose-answers');
    for (const [name, inventory_unit] of [['Advion Fire Ant Bait', 'lb'], ['Extinguish Plus', null]]) {
      const epa_reg_number = name === 'Extinguish Plus' ? '2724-496' : '100-1481';
      await mockPg('products_catalog').where({ name }).update({ active: false });
      await mockPg('products_catalog').insert({ name, category: 'insecticide', active: true, tech_selectable: true, epa_reg_number, inventory_unit });
    }
    const { hash } = (await send()).body.answers.find(({ slug }) => slug === 'bigheaded-ant');
    await send('POST', '/bigheaded-ant/approve', { hash });
    const viewer = { isAdmin: true, actorId: '11111111-1111-4111-8111-111111111111' };
    const read = async () => (await answersFor(['bigheaded-ant'], { viewer })).get('bigheaded-ant');
    const first = await read();
    expect(first.gear.map(({ name }) => name)).toEqual(['Hand spreader']);
    expect(first.use.products[0].order).toMatchObject({ orderSize: { unit: 'lb' } });
    expect(first.use.products[0].order.byName).toBeUndefined();
    expect(first.better.products[0].order).toMatchObject({ byName: true, onList: null });
    await mockPg('item_asks').insert({ technician_id: viewer.actorId, client_id: viewer.actorId, kind: 'product', name: 'Extinguish Plus', quantity: 1 });
    expect((await read()).better.products[0].order.onList).toBe('On the list');
  });

  test('a line that changed since waits for him again', async () => {
    expect((await send('POST', '/ghost-ant/approve', { hash: 'older words' })).status).toBe(409);
    expect((await send('POST', '/no-such-pest/approve', { hash: 'x' })).status).toBe(404);
    await mockPg('diagnose_answer_approvals').insert({ slug: 'ghost-ant', content_hash: 'older words' });
    expect((await ghost()).approved).toBe(false);
  });

  test.each([
    ['one hidden from technicians', { tech_selectable: false, epa_reg_number: '100-1498' }, false],
    ['one with another label', { tech_selectable: true, epa_reg_number: '100-1498X' }, false],
    ['the one that was checked', { tech_selectable: true, epa_reg_number: '100-1498' }, true],
  ])('a product is ready only when a technician may use it: %s', async (_which, row, ready) => {
    await mockPg('products_catalog').where({ name: 'Advion Ant Bait Gel' }).update({ active: false, name: 'Old gel' });
    await mockPg('products_catalog').insert({ name: 'Advion Ant Bait Gel', category: 'insecticide', active: true, ...row });
    expect((await ghost()).use.products).toMatchObject([{ name: 'Advion Ant Bait Gel', ready }]);
  });

  test.each([['an office login', { role: 'admin', email: 'office@example.com' }], ['a technician', { role: 'technician', email: 'tech@example.com' }]])('%s can neither read nor approve', async (_who, viewer) => {
    Object.assign(mockViewer, viewer);
    expect((await send()).status).toBe(403);
    expect((await send('POST', '/ghost-ant/approve', { hash: 'x' })).status).toBe(403);
    expect((await send('DELETE', '/ghost-ant/approve')).status).toBe(403);
  });
});
