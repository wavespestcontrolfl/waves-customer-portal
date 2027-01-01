/**
 * GET /admin/dispatch/:serviceId/pest-recap/context is what the pest Fast Complete sheet opens with. With
 * the answer always carries `wrapUp: true` (the Wrap-up section is part of the sheet) beside the context.
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';

let mockDbCurrent = null;
jest.mock('../models/db', () => {
  const chain = {};
  for (const m of ['where', 'whereIn', 'whereNot', 'whereNull', 'whereRaw', 'leftJoin', 'join', 'select', 'orderBy', 'limit']) chain[m] = () => chain;
  chain.first = async () => null;
  chain.then = (resolve) => Promise.resolve([]).then(resolve);
  chain.catch = () => chain;
  const proxy = (...args) => (mockDbCurrent ? mockDbCurrent(...args) : chain);
  proxy.transaction = () => Promise.resolve();
  proxy.raw = (sql) => ({ toString: () => sql });
  proxy.fn = { now: () => new Date() };
  proxy.schema = { hasTable: async () => true, hasColumn: async () => true };
  return proxy;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/job-costing', () => ({
  calculateJobCost: jest.fn(async () => ({})),
  resolveServiceRecord: jest.requireActual('../services/job-costing').resolveServiceRecord,
}));
jest.mock('../services/time-tracking', () => ({ adminEditEntry: jest.fn(async () => ({})) }));
jest.mock('../services/pest-recap', () => ({ ...jest.requireActual('../services/pest-recap'), buildRecapContext: jest.fn(), submitRecap: jest.fn() }));

const router = require('../routes/admin-dispatch');
const PestRecap = require('../services/pest-recap');

function routeLayer(method, routePath) {
  return router.stack.find((l) => l.route && l.route.path === routePath && l.route.methods[method]);
}

function invoke(method, routePath, { params = {}, body, query = {}, actor = { techRole: 'admin', technicianId: 'admin-1' } } = {}) {
  const layer = routeLayer(method, routePath);
  const handler = layer.route.stack[layer.route.stack.length - 1].handle;
  const res = {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.body = payload; return this; },
  };
  return new Promise((resolve, reject) => {
    handler({ params, body, query, ...actor }, res, (err) => (err ? reject(err) : resolve(res)))
      .then(() => resolve(res))
      .catch(reject);
  });
}


const CONTEXT_PATH = '/:serviceId/pest-recap/context';
const params = { serviceId: 'visit-1' };

// A scripted db: scheduled_services -> the owning row (assertRecapOwnership).
const dbWithOwner = (technician_id) => (table) => {
  const chain = {};
  for (const m of ['where', 'select', 'leftJoin', 'orderBy']) chain[m] = () => chain;
  chain.first = async () => (table === 'scheduled_services' ? { id: 'visit-1', technician_id, status: 'confirmed', scheduled_date: require('../utils/datetime-et').etDateString(new Date()), service_type: 'Pest Control' } : null);
  chain.then = (resolve) => Promise.resolve([]).then(resolve);
  return chain;
};

describe('GET pest-recap/context carries the Wrap-up key', () => {
  // No serviceType reads as a pest visit, so every answer here also carries stockAdvisory.
  const CONTEXT = { ok: true, eligible: true, service: { id: 'visit-1' }, products: [] };
  beforeEach(() => {
    mockDbCurrent = dbWithOwner('tech-1');
    PestRecap.buildRecapContext.mockReset().mockResolvedValue(CONTEXT);
  });
  afterEach(() => {
    mockDbCurrent = null;
  });

  test('wrapUp is true beside the unchanged context', async () => {
    const res = await invoke('get', CONTEXT_PATH, { params, actor: { techRole: 'technician', technicianId: 'tech-1' } });
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({ ...CONTEXT, wrapUp: true, stockAdvisory: true });
  });

  test('lawn_products: the one read brings what the lawn page of the same stop reads of a product', async () => {
    PestRecap.buildRecapContext.mockResolvedValue({ ...CONTEXT, products: [{ id: 'p-1', name: 'Celsius WG', target_pests: [] }] });
    const both = await invoke('get', CONTEXT_PATH, { params, query: { include: 'common_products,lawn_products' } });
    expect(PestRecap.buildRecapContext.mock.calls[0][2]).toEqual({ includeCommonProducts: true, productColumns: expect.arrayContaining(['target_pests', 'hrac_group', 'use_site_rates']) });
    expect(Object.keys(both.body.products[0])).toEqual(expect.arrayContaining(['dial_rates', 'spot_water', 'treats']));
    await invoke('get', CONTEXT_PATH, { params, query: { include: 'common_products' } });
    expect(PestRecap.buildRecapContext.mock.calls[1][2]).toEqual({ includeCommonProducts: true, productColumns: [] });
  });

  test('a refused context carries no wrapUp, and a technician cannot read another technician\'s visit', async () => {
    PestRecap.buildRecapContext.mockResolvedValue({ ok: false, reason: 'not_found' });
    const missing = await invoke('get', CONTEXT_PATH, { params });
    expect(missing.statusCode).toBe(404);
    expect(missing.body).toEqual({ error: 'not_found' });
    mockDbCurrent = dbWithOwner('tech-2');
    const other = await invoke('get', CONTEXT_PATH, { params, actor: { techRole: 'technician', technicianId: 'tech-1' } });
    expect(other.statusCode).toBe(403);
  });
});

describe('GET pest-recap/context carries the one-tap gate (GATE_ONE_TAP_REPORT)', () => {
  const saved = process.env.GATE_ONE_TAP_REPORT;
  // A visit of a recurring series: the one-tap report is the recurring pest sheet only.
  const CONTEXT = { ok: true, eligible: true, service: { id: 'visit-1', isRecurring: true }, products: [] };
  beforeEach(() => {
    mockDbCurrent = dbWithOwner('tech-1');
    PestRecap.buildRecapContext.mockReset().mockResolvedValue(CONTEXT);
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.GATE_ONE_TAP_REPORT; else process.env.GATE_ONE_TAP_REPORT = saved;
    mockDbCurrent = null;
  });

  test.each([undefined, '', 'false', '1', 'TRUE', 'on'])('gate %p: no oneTap key, the context exactly as before', async (value) => {
    if (value === undefined) delete process.env.GATE_ONE_TAP_REPORT; else process.env.GATE_ONE_TAP_REPORT = value;
    const res = await invoke('get', CONTEXT_PATH, { params });
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({ ...CONTEXT, wrapUp: true, stockAdvisory: true });
    expect('oneTap' in res.body).toBe(false);
  });

  test('gate on (exactly true): oneTap is true beside the unchanged context, and wrapUp stays its own key', async () => {
    process.env.GATE_ONE_TAP_REPORT = 'true';
    const res = await invoke('get', CONTEXT_PATH, { params, actor: { techRole: 'technician', technicianId: 'tech-1' } });
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({ ...CONTEXT, wrapUp: true, oneTap: true, stockAdvisory: true });
  });

  test.each([false, undefined])('gate on, a visit outside a recurring series (isRecurring %p): no oneTap key', async (isRecurring) => {
    process.env.GATE_ONE_TAP_REPORT = 'true';
    const oneTime = { ...CONTEXT, service: { id: 'visit-1', ...(isRecurring === undefined ? {} : { isRecurring }) } };
    PestRecap.buildRecapContext.mockResolvedValue(oneTime);
    const res = await invoke('get', CONTEXT_PATH, { params });
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({ ...oneTime, wrapUp: true, stockAdvisory: true });
  });

  test.each([
    ['the pest re-service', { isRecurring: false, serviceKey: 'pest_re_service' }],
    ['a free callback under a regular key', { isRecurring: false, isCallback: true, serviceKey: 'pest_general_quarterly' }],
  ])('gate on, %s (a re-service): oneTap is true', async (_label, visit) => {
    process.env.GATE_ONE_TAP_REPORT = 'true';
    const reservice = { ...CONTEXT, service: { id: 'visit-1', ...visit } };
    PestRecap.buildRecapContext.mockResolvedValue(reservice);
    const res = await invoke('get', CONTEXT_PATH, { params });
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({ ...reservice, wrapUp: true, oneTap: true, stockAdvisory: true });
  });

  test('gate on: a refused context carries no oneTap', async () => {
    process.env.GATE_ONE_TAP_REPORT = 'true';
    PestRecap.buildRecapContext.mockResolvedValue({ ok: false, reason: 'not_found' });
    const missing = await invoke('get', CONTEXT_PATH, { params });
    expect(missing.statusCode).toBe(404);
    expect(missing.body).toEqual({ error: 'not_found' });
  });
});

describe('GET pest-recap/context carries the pest stock advisory', () => {
  const savedOneTap = process.env.GATE_ONE_TAP_REPORT;
  const CONTEXT = { ok: true, eligible: true, service: { id: 'visit-1', serviceType: 'Quarterly Pest Control' }, products: [] };
  beforeEach(() => {
    delete process.env.GATE_ONE_TAP_REPORT;
    mockDbCurrent = dbWithOwner('tech-1');
    PestRecap.buildRecapContext.mockReset().mockResolvedValue(CONTEXT);
  });
  afterEach(() => {
    if (savedOneTap === undefined) delete process.env.GATE_ONE_TAP_REPORT; else process.env.GATE_ONE_TAP_REPORT = savedOneTap;
    mockDbCurrent = null;
  });

  test('a pest visit: stockAdvisory is true, on any pest sheet (not only one-tap)', async () => {
    const res = await invoke('get', CONTEXT_PATH, { params });
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({ ...CONTEXT, wrapUp: true, stockAdvisory: true });
  });

  test('a mosquito visit: stockAdvisory is true too (owner 2026-11-26: stock never blocks any visit type)', async () => {
    const mosquito = { ...CONTEXT, service: { id: 'visit-1', serviceType: 'Mosquito Control' } };
    PestRecap.buildRecapContext.mockResolvedValue(mosquito);
    const res = await invoke('get', CONTEXT_PATH, { params });
    expect(res.body).toEqual({ ...mosquito, wrapUp: true, stockAdvisory: true });
  });
});

describe('POST pest-recap on a visit with no customer yet', () => {
  beforeEach(() => { mockDbCurrent = dbWithOwner('tech-1'); PestRecap.submitRecap.mockReset(); });
  afterEach(() => { mockDbCurrent = null; });

  test('answers 409 with the office message and its code', async () => {
    PestRecap.submitRecap.mockResolvedValue({ ok: false, reason: 'visit_has_no_customer' });
    const res = await invoke('post', '/:serviceId/pest-recap', { params, body: { technicianNotes: 'Done.' } });
    expect(res.statusCode).toBe(409);
    expect(res.body).toEqual({ error: 'This visit has no customer yet. Link a customer before completing it.', code: 'visit_has_no_customer' });
  });

  test('another refusal still answers its own status with the bare reason', async () => {
    PestRecap.submitRecap.mockResolvedValue({ ok: false, reason: 'not_pest_control' });
    const res = await invoke('post', '/:serviceId/pest-recap', { params, body: { technicianNotes: 'Done.' } });
    expect(res.statusCode).toBe(409);
    expect(res.body).toEqual({ error: 'not_pest_control' });
  });
});

describe('GET pest-recap/context rechecks tech ownership after reading recentCustomerComms', () => {
  const closeoutHandoff = require('../services/closeout-handoff');
  const today = require('../utils/datetime-et').etDateString(new Date());
  const CONTEXT = {
    ok: true,
    eligible: true,
    service: { id: 'visit-1', customerId: 'cust-1', scheduledDate: today, serviceType: 'Quarterly Pest Control' },
    products: [],
  };
  const MESSAGES = { reported: [], messages: [{ source: 'Text', day: '2026-12-17', text: 'Ants by kitchen sink.' }] };
  let handoffSpy;
  beforeEach(() => {
    PestRecap.buildRecapContext.mockReset().mockResolvedValue(CONTEXT);
    handoffSpy = jest.spyOn(closeoutHandoff, 'handoffContextField').mockResolvedValue({
      recentCustomerComms: ['Customer text 2026-12-17: Ants by kitchen sink.'],
      customerMessages: MESSAGES,
    });
  });
  afterEach(() => {
    handoffSpy.mockRestore();
    mockDbCurrent = null;
  });

  test('omits recentCustomerComms when visit is reassigned to another tech mid-read', async () => {
    let reads = 0;
    mockDbCurrent = (table) => {
      const chain = {};
      for (const m of ['where', 'select', 'leftJoin', 'orderBy']) chain[m] = () => chain;
      chain.first = async () => {
        if (table !== 'scheduled_services') return null;
        reads += 1;
        return { id: 'visit-1', customer_id: 'cust-1', technician_id: reads === 1 ? 'tech-1' : 'tech-2', status: 'confirmed', scheduled_date: today, service_type: 'Quarterly Pest Control' };
      };
      chain.then = (resolve) => Promise.resolve([]).then(resolve);
      return chain;
    };
    const res = await invoke('get', CONTEXT_PATH, { params, actor: { techRole: 'technician', technicianId: 'tech-1' } });
    expect(res.statusCode).toBe(200);
    expect(res.body.recentCustomerComms).toBeUndefined();
    expect(res.body.customerMessages).toBeUndefined();
  });

  test('GET customer-messages: the assigned tech reads them, another tech is refused, and a mid-read reassignment drops them', async () => {
    const spy = jest.spyOn(closeoutHandoff, 'customerMessagesForVisit').mockResolvedValue({ customerMessages: MESSAGES });
    const read = () => invoke('get', '/:serviceId/customer-messages', { params, actor: { techRole: 'technician', technicianId: 'tech-1' } });
    const visitOwnedBy = (ownerAt) => {
      let reads = 0;
      return () => {
        const chain = { where: () => chain };
        chain.first = async () => { reads += 1; return { id: 'visit-1', customer_id: 'cust-1', technician_id: ownerAt(reads), status: 'confirmed', scheduled_date: today, service_type: 'Lawn Assessment' }; };
        return chain;
      };
    };
    mockDbCurrent = visitOwnedBy(() => 'tech-1');
    expect((await read()).body).toEqual({ customerMessages: MESSAGES });
    expect(spy.mock.calls[0][1]).toEqual({ id: 'visit-1', customerId: 'cust-1', scheduledDate: today, serviceType: 'Lawn Assessment' });
    mockDbCurrent = visitOwnedBy((n) => (n < 3 ? 'tech-1' : 'tech-2'));
    expect((await read()).body).toEqual({});
    spy.mockClear();
    mockDbCurrent = visitOwnedBy(() => 'tech-2');
    expect((await read()).statusCode).toBe(403);
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  test('keeps recentCustomerComms when visit ownership, customer, and date still match', async () => {
    mockDbCurrent = dbWithOwner('tech-1');
    const res = await invoke('get', CONTEXT_PATH, { params, actor: { techRole: 'technician', technicianId: 'tech-1' } });
    expect(res.statusCode).toBe(200);
    expect(res.body.recentCustomerComms).toEqual(['Customer text 2026-12-17: Ants by kitchen sink.']);
  });

  test('fails soft on DB error during ownership recheck (omits recentCustomerComms without failing the sheet)', async () => {
    let reads = 0;
    handoffSpy.mockResolvedValue({
      lastTechHandoff: { date: 'Sep 18', techName: 'Adam', summary: 'Checked garage.' },
      recentCustomerComms: ['Customer text 2026-12-17: Ants by kitchen sink.'],
    });
    mockDbCurrent = (table) => {
      const chain = {};
      for (const m of ['where', 'select', 'leftJoin', 'orderBy']) chain[m] = () => chain;
      chain.first = async () => {
        if (table !== 'scheduled_services') return null;
        reads += 1;
        if (reads === 2) throw new Error('transient db blip');
        return { id: 'visit-1', customer_id: 'cust-1', technician_id: 'tech-1', status: 'confirmed', scheduled_date: today, service_type: 'Quarterly Pest Control' };
      };
      chain.then = (resolve) => Promise.resolve([]).then(resolve);
      return chain;
    };
    const res = await invoke('get', CONTEXT_PATH, { params, actor: { techRole: 'technician', technicianId: 'tech-1' } });
    expect(res.statusCode).toBe(200);
    expect(res.body.recentCustomerComms).toBeUndefined();
    expect(res.body.lastTechHandoff).toEqual({ date: 'Sep 18', techName: 'Adam', summary: 'Checked garage.' });
  });
});
