/**
 * GET /admin/protocols/job-card/:serviceId and /job-card/mix (GATE_JOB_CARD).
 *
 * Pins: the gate is read at call time and answers { enabled: false } with no
 * service work when off; the routes stay tech-accessible (no requireAdmin);
 * the literal /mix segment is registered before the :serviceId param; ids are
 * validated before any read; and the response carries codes only under
 * strip.access.codes.
 */

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';

// db is only touched by the technician ownership check: the chain resolves
// fn.ownedRow (a row = the tech owns the visit; null = not theirs).
const mockOutlook = new Map();
jest.mock('../services/procurement/stock-outlook', () => ({ currentStockOutlook: async () => mockOutlook }));
jest.mock('../models/db', () => {
  const chain = {};
  for (const m of ['whereNotIn', 'whereILike', 'orWhereILike', 'orWhereNull', 'orderBy', 'limit']) chain[m] = () => chain;
  chain.where = (...args) => {
    fn.whereCalls.push(args);
    if (typeof args[0] === 'function') args[0].call(chain);
    return chain;
  };
  chain.select = (...cols) => { fn.selected = cols; return chain; };
  chain.modify = (fn2) => { fn2(chain); return chain; };
  chain.first = async () => fn.ownedRow;
  // Awaiting the chain (the product search) resolves fn.products.
  chain.then = (res, rej) => Promise.resolve(fn.products).then(res, rej);
  function fn() { return chain; }
  fn.ownedRow = null;
  fn.products = [];
  fn.selected = null;
  fn.whereCalls = [];
  fn.raw = () => ({});
  fn.schema = { hasTable: async () => true };
  return fn;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/job-card', () => {
  const actual = jest.requireActual('../services/job-card');
  return {
    ...actual,
    buildJobCard: jest.fn(),
    mixForProduct: jest.fn(),
  };
});

const jobCard = require('../services/job-card');
const protocolsRouter = require('../routes/admin-protocols');

const SERVICE_ID = '11111111-2222-4333-8444-555555555555';

const layerFor = (path) => protocolsRouter.stack.find((l) => l.route && l.route.path === path && l.route.methods.get);

async function run(path, query = {}) {
  const layer = layerFor(path);
  if (!layer) throw new Error(`route not found: GET ${path}`);
  const handler = layer.route.stack[layer.route.stack.length - 1].handle;
  const res = { statusCode: 200, body: null, set: jest.fn(), status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
  const params = path.includes(':serviceId') ? { serviceId: query.serviceId } : {};
  await handler({ params, query, ...(query.__tech ? { techRole: 'technician', technicianId: 'tech-1' } : {}) }, res, (err) => { throw err; });
  return res;
}
const db = require('../models/db');

describe('job-card routes', () => {
  beforeEach(() => {
    delete process.env.GATE_JOB_CARD;
    jobCard.buildJobCard.mockReset();
    jobCard.mixForProduct.mockReset();
  });

  test('schedule readiness requires GATE_JOB_CARD and validates the bounded batch before reading', async () => {
    expect((await run('/job-card/readiness', { serviceIds: SERVICE_ID })).body).toEqual({ enabled: false });
    process.env.GATE_JOB_CARD = 'true';
    for (const serviceIds of ['', 'invalid', [SERVICE_ID], Array(7).fill(SERVICE_ID).join(',')]) {
      expect((await run('/job-card/readiness', { serviceIds })).statusCode).toBe(400);
    }
    expect(jobCard.buildJobCard).not.toHaveBeenCalled();
  });

  test('readiness deduplicates ids and uses the view without paragraph generation', async () => {
    process.env.GATE_JOB_CARD = 'true';
    const summary = { serviceId: SERVICE_ID, issues: [{ kind: 'weather', status: 'hold', label: 'Weather hold' }] };
    jobCard.buildJobCard.mockResolvedValue(summary);
    const response = await run('/job-card/readiness', { serviceIds: `${SERVICE_ID},${SERVICE_ID}` });
    expect(response.body).toEqual({ enabled: true, visits: [summary] });
    expect(jobCard.buildJobCard).toHaveBeenCalledTimes(1);
    expect(jobCard.buildJobCard).toHaveBeenCalledWith(SERVICE_ID, { readinessOnly: true, stockOutlook: mockOutlook, deps: { once: expect.any(Function), readWidth: 4 } });
    expect(response.set).toHaveBeenCalledWith('Cache-Control', 'private, no-store');
  });

  test('readiness adds each low product’s place on the order list, and keeps the warning when that read fails', async () => {
    process.env.GATE_JOB_CARD = 'true';
    const queue = require('../services/inventory-restock-queue');
    const stock = [{ productId: 'taurus', name: 'Taurus SC', status: 'low', note: '20 fl oz left' }];
    jobCard.buildJobCard.mockResolvedValue({ serviceId: SERVICE_ID, issues: [], stock });
    const order = { orderSize: null, onList: 'Asked', request: null };
    const read = jest.spyOn(queue, 'orderStateFor').mockResolvedValueOnce(new Map([['taurus', order]]));
    db.ownedRow = { id: SERVICE_ID };
    const [visit] = (await run('/job-card/readiness', { serviceIds: SERVICE_ID, __tech: true })).body.visits;
    expect(read).toHaveBeenCalledWith(['taurus'], expect.objectContaining({ isAdmin: false }));
    expect(visit).toMatchObject({ ordersReadAt: expect.any(String), stock: [{ ...stock[0], order }] });
    read.mockRejectedValueOnce(new Error('down'));
    expect((await run('/job-card/readiness', { serviceIds: SERVICE_ID })).body.visits[0].stock).toEqual([{ ...stock[0], order: null }]);
    read.mockRestore();
  });

  test('the card gives every product its place on the order list, low or not, and still opens when that read fails', async () => {
    process.env.GATE_JOB_CARD = 'true';
    const queue = require('../services/inventory-restock-queue');
    jobCard.buildJobCard.mockResolvedValue({ serviceId: SERVICE_ID, products: [{ id: 'dipel', name: 'DiPel PRO DF', lowStock: false, order: { quantity: 1, unit: 'lb' } }] });
    const order = { orderSize: { key: 'pack' }, onList: null, request: null, cart: true };
    const read = jest.spyOn(queue, 'orderStateFor').mockResolvedValueOnce(new Map([['dipel', order]]));
    db.ownedRow = { id: SERVICE_ID };
    const query = { serviceId: SERVICE_ID, __tech: true };
    expect((await run('/job-card/:serviceId', query)).body.products[0].order).toEqual({ quantity: 1, unit: 'lb', cart: { productId: 'dipel', name: 'DiPel PRO DF', ordersReadAt: expect.any(String), order } });
    expect(read).toHaveBeenCalledWith(['dipel'], { isAdmin: false, actorId: 'tech-1' });
    read.mockRejectedValueOnce(new Error('down'));
    expect((await run('/job-card/:serviceId', query)).body).toMatchObject({ serviceId: SERVICE_ID, products: [{ id: 'dipel', order: { quantity: 1, unit: 'lb' } }] });
    read.mockRestore();
  });

  test('readiness withholds another technician’s visit and a visit reassigned while building', async () => {
    process.env.GATE_JOB_CARD = 'true';
    db.ownedRow = null;
    const query = { serviceIds: SERVICE_ID, __tech: true };
    expect((await run('/job-card/readiness', query)).body.visits[0].issues[0].label).toBe('Check unavailable');
    expect(jobCard.buildJobCard).not.toHaveBeenCalled();
    db.ownedRow = { id: SERVICE_ID };
    jobCard.buildJobCard.mockImplementation(async () => { db.ownedRow = null; return { serviceId: SERVICE_ID, issues: [] }; });
    expect((await run('/job-card/readiness', query)).body.visits[0].issues[0].label).toBe('Check unavailable');
  });

  test('a failed readiness read stays unknown and a live kill withdraws the batch', async () => {
    process.env.GATE_JOB_CARD = 'true';
    jobCard.buildJobCard.mockRejectedValue(new Error('Source unavailable'));
    expect((await run('/job-card/readiness', { serviceIds: SERVICE_ID })).body.visits[0].issues[0].status).toBe('unknown');
    jobCard.buildJobCard.mockImplementation(async () => {
      delete process.env.GATE_JOB_CARD;
      return { serviceId: SERVICE_ID, issues: [] };
    });
    expect((await run('/job-card/readiness', { serviceIds: SERVICE_ID })).body).toEqual({ enabled: false });
  });

  test('the Tank search route: gate-off answers enabled:false; a 2+ char term returns id/name/category only (Codex r13 P1)', async () => {
    expect((await run('/job-card/products', { q: 'cel', __tech: true })).body).toEqual({ enabled: false, products: [] });
    process.env.GATE_JOB_CARD = 'true';
    expect((await run('/job-card/products', { q: 'c', __tech: true })).body).toEqual({ enabled: true, products: [] });
    db.whereCalls = [];
    db.products = [{ id: 'p1', name: 'Celsius WG', category: 'herbicide' }];
    const res = await run('/job-card/products', { q: 'cel', __tech: true });
    expect(res.body).toEqual({ enabled: true, products: db.products });
    // No rate or pricing columns leave this route.
    expect(db.selected).toEqual(['id', 'name', 'category']);
    // Quarantined products (tech_selectable = false, e.g. AzProp Select) are filtered out of Tank search.
    expect(db.whereCalls.some((args) => args[0] === 'tech_selectable' && args[1] === true)).toBe(true);
  });

  test('tech-accessible: neither route carries requireAdmin', () => {
    for (const path of ['/job-card/:serviceId', '/job-card/mix']) {
      expect(layerFor(path).route.stack.map((s) => s.handle.name)).not.toContain('requireAdmin');
    }
  });

  test('/job-card/mix is registered before /job-card/:serviceId', () => {
    const idx = (path) => protocolsRouter.stack.findIndex((l) => l.route && l.route.path === path);
    expect(idx('/job-card/mix')).toBeLessThan(idx('/job-card/:serviceId'));
  });

  test('gate off → { enabled: false } and no service call', async () => {
    const res = await run('/job-card/:serviceId', { serviceId: SERVICE_ID });
    expect(res.body).toEqual({ enabled: false });
    expect(jobCard.buildJobCard).not.toHaveBeenCalled();
    const mix = await run('/job-card/mix', { productId: SERVICE_ID, gallons: '110' });
    expect(mix.body).toEqual({ enabled: false });
    expect(jobCard.mixForProduct).not.toHaveBeenCalled();
  });

  test('gate on → card passes through; bad id is 400 before any read', async () => {
    process.env.GATE_JOB_CARD = 'true';
    jobCard.buildJobCard.mockResolvedValue({ enabled: true, strip: { access: { codes: [{ label: 'Property gate', code: '4545#' }] } }, paragraph: { text: 'Gate code on file.', source: 'template' } });
    const res = await run('/job-card/:serviceId', { serviceId: SERVICE_ID });
    expect(res.statusCode).toBe(200);
    expect(res.body.strip.access.codes[0].code).toBe('4545#');
    expect(res.body.paragraph.text).not.toContain('4545');
    const bad = await run('/job-card/:serviceId', { serviceId: 'nope' });
    expect(bad.statusCode).toBe(400);
    expect(jobCard.buildJobCard).toHaveBeenCalledTimes(1);
  });

  test('a technician token reads only its current assignment; admins are unscoped (PR r2 P1)', async () => {
    process.env.GATE_JOB_CARD = 'true';
    jobCard.buildJobCard.mockResolvedValue({ enabled: true, strip: { access: { codes: [] } } });
    jobCard.mixForProduct.mockResolvedValue({ amount: 1 });
    db.ownedRow = null;
    expect((await run('/job-card/:serviceId', { serviceId: SERVICE_ID, __tech: true })).statusCode).toBe(404);
    expect((await run('/job-card/mix', { serviceId: SERVICE_ID, productId: SERVICE_ID, gallons: '1', __tech: true })).statusCode).toBe(404);
    expect(jobCard.buildJobCard).not.toHaveBeenCalled();
    expect(jobCard.mixForProduct).not.toHaveBeenCalled();
    db.ownedRow = { id: SERVICE_ID };
    expect((await run('/job-card/:serviceId', { serviceId: SERVICE_ID, __tech: true })).statusCode).toBe(200);
    // Ownership lost between the build and the answer → withheld.
    jobCard.buildJobCard.mockImplementation(async () => { db.ownedRow = null; return { enabled: true, strip: { access: { codes: [{ code: '4545#' }] } } }; });
    expect((await run('/job-card/:serviceId', { serviceId: SERVICE_ID, __tech: true })).statusCode).toBe(404);
    // Admin: no db touch, straight through.
    jobCard.buildJobCard.mockResolvedValue({ enabled: true, strip: { access: { codes: [] } } });
    expect((await run('/job-card/:serviceId', { serviceId: SERVICE_ID })).statusCode).toBe(200);
  });

  test('a technician sees no vendor pricing; an admin does; a catalog outage is 503 on both routes (PR r4 P1/P2)', async () => {
    process.env.GATE_JOB_CARD = 'true';
    jobCard.buildJobCard.mockResolvedValue({ enabled: true, strip: { access: { codes: [] } } });
    jobCard.mixForProduct.mockResolvedValue({ amount: 1 });
    db.ownedRow = { id: SERVICE_ID };
    await run('/job-card/:serviceId', { serviceId: SERVICE_ID, __tech: true });
    expect(jobCard.buildJobCard).toHaveBeenLastCalledWith(SERVICE_ID, { includePricing: false, selectedConditionalProductIds: [], stockOutlook: mockOutlook, deps: { readWidth: 4 } });
    await run('/job-card/mix', { serviceId: SERVICE_ID, productId: SERVICE_ID, gallons: '1', __tech: true });
    expect(jobCard.mixForProduct).toHaveBeenLastCalledWith(SERVICE_ID, 1, { serviceId: SERVICE_ID, includePricing: false, selectedConditionalProductIds: [] });
    await run('/job-card/:serviceId', { serviceId: SERVICE_ID });
    expect(jobCard.buildJobCard).toHaveBeenLastCalledWith(SERVICE_ID, { includePricing: true, selectedConditionalProductIds: [], stockOutlook: mockOutlook, deps: { readWidth: 4 } });
    const outage = Object.assign(new Error('Product catalog unavailable'), { statusCode: 503 });
    jobCard.mixForProduct.mockRejectedValue(outage);
    jobCard.buildJobCard.mockRejectedValue(outage);
    expect((await run('/job-card/mix', { serviceId: SERVICE_ID, productId: SERVICE_ID, gallons: '1' })).statusCode).toBe(503);
    expect((await run('/job-card/:serviceId', { serviceId: SERVICE_ID })).statusCode).toBe(503);
  });

  test('the Plan tab ticks ride in as a product id list; anything else is a 400 before any read', async () => {
    process.env.GATE_JOB_CARD = 'true';
    jobCard.buildJobCard.mockResolvedValue({ enabled: true, strip: { access: { codes: [] } } });
    db.ownedRow = { id: SERVICE_ID };
    const other = '99999999-2222-4333-8444-555555555555';
    await run('/job-card/:serviceId', { serviceId: SERVICE_ID, selectedConditionalProductIds: `${SERVICE_ID}, ${other}` });
    expect(jobCard.buildJobCard).toHaveBeenLastCalledWith(SERVICE_ID, { includePricing: true, selectedConditionalProductIds: [SERVICE_ID, other], stockOutlook: mockOutlook, deps: { readWidth: 4 } });
    jobCard.buildJobCard.mockClear();
    for (const bad of ['nope', `${SERVICE_ID},nope`, { a: SERVICE_ID }, Array(51).fill(SERVICE_ID).join(',')]) {
      expect((await run('/job-card/:serviceId', { serviceId: SERVICE_ID, selectedConditionalProductIds: bad })).statusCode).toBe(400);
    }
    expect(jobCard.buildJobCard).not.toHaveBeenCalled();
  });

  test('the Tank search reads the same ticks as the card; a bad list is a 400 before any read', async () => {
    process.env.GATE_JOB_CARD = 'true';
    jobCard.mixForProduct.mockResolvedValue({ amount: 1, unit: 'oz' });
    db.ownedRow = { id: SERVICE_ID };
    const other = '99999999-2222-4333-8444-555555555555';
    await run('/job-card/mix', { serviceId: SERVICE_ID, productId: SERVICE_ID, gallons: '110', selectedConditionalProductIds: `${SERVICE_ID},${other}` });
    expect(jobCard.mixForProduct).toHaveBeenLastCalledWith(SERVICE_ID, 110, { serviceId: SERVICE_ID, includePricing: true, selectedConditionalProductIds: [SERVICE_ID, other] });
    jobCard.mixForProduct.mockClear();
    for (const bad of ['nope', { a: SERVICE_ID }, Array(51).fill(SERVICE_ID).join(',')]) {
      expect((await run('/job-card/mix', { serviceId: SERVICE_ID, productId: SERVICE_ID, gallons: '110', selectedConditionalProductIds: bad })).statusCode).toBe(400);
    }
    expect(jobCard.mixForProduct).not.toHaveBeenCalled();
  });

  test('mix validates gallons and productId', async () => {
    process.env.GATE_JOB_CARD = 'true';
    jobCard.mixForProduct.mockResolvedValue({ amount: 0.75, unit: 'oz' });
    expect((await run('/job-card/mix', { serviceId: SERVICE_ID, productId: SERVICE_ID, gallons: '5' })).statusCode).toBe(400);
    expect((await run('/job-card/mix', { serviceId: SERVICE_ID, productId: 'x', gallons: '1' })).statusCode).toBe(400);
    // The visit's rig decides the carrier: no serviceId, no mix.
    expect((await run('/job-card/mix', { productId: SERVICE_ID, gallons: '1' })).statusCode).toBe(400);
    // The FlowZone's 4 gal is a button on pest and tree & shrub stops.
    expect((await run('/job-card/mix', { serviceId: SERVICE_ID, productId: SERVICE_ID, gallons: '4' })).statusCode).toBe(200);
    const ok = await run('/job-card/mix', { serviceId: SERVICE_ID, productId: SERVICE_ID, gallons: '1' });
    expect(ok.body).toEqual({ enabled: true, amount: 0.75, unit: 'oz' });
    expect(jobCard.mixForProduct).toHaveBeenCalledWith(SERVICE_ID, 1, { serviceId: SERVICE_ID, includePricing: true, selectedConditionalProductIds: [] });
  });

  test('a rig pick replaces gallons: a full tank of that rig, validated as an id, scoped to the technician', async () => {
    process.env.GATE_JOB_CARD = 'true';
    jobCard.mixForProduct.mockResolvedValue({ amount: 0.34, unit: 'oz', gallons: 4 });
    expect((await run('/job-card/mix', { serviceId: SERVICE_ID, productId: SERVICE_ID, rig: 'sys-3' })).statusCode).toBe(400);
    expect(jobCard.mixForProduct).not.toHaveBeenCalled();
    const rig = await run('/job-card/mix', { serviceId: SERVICE_ID, productId: SERVICE_ID, rig: SERVICE_ID });
    expect(rig.body).toEqual({ enabled: true, amount: 0.34, unit: 'oz', gallons: 4 });
    // An admin doses on any calibration.
    expect(jobCard.mixForProduct).toHaveBeenLastCalledWith(SERVICE_ID, null, { serviceId: SERVICE_ID, includePricing: true, selectedConditionalProductIds: [], equipmentSystemId: SERVICE_ID, technicianId: null });
    // A technician's pick carries their id: only a shared calibration or their own may dose it (Codex r1 P1).
    db.ownedRow = { id: SERVICE_ID };
    await run('/job-card/mix', { serviceId: SERVICE_ID, productId: SERVICE_ID, rig: SERVICE_ID, __tech: true });
    expect(jobCard.mixForProduct).toHaveBeenLastCalledWith(SERVICE_ID, null, { serviceId: SERVICE_ID, includePricing: false, selectedConditionalProductIds: [], equipmentSystemId: SERVICE_ID, technicianId: 'tech-1' });
  });
});
