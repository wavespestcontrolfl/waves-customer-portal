/**
 * GET /admin/dispatch/:serviceId/{termite-treatment,termite-inspection,rodent-trapping,mosquito}/fast-context: a technician only
 * reads their own visit, a missing visit is 404, a visit that is not a short-form
 * visit of that type is a 409, and an ineligible one is a 200 with its reason.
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
jest.mock('../services/termite-treatment-fast-context', () => ({ buildTermiteTreatmentFastContext: jest.fn(), buildTermiteInspectionFastContext: jest.fn(), buildRodentTrappingFastContext: jest.fn(), buildMosquitoFastContext: jest.fn() }));

const router = require('../routes/admin-dispatch');
const contexts = require('../services/termite-treatment-fast-context');

function routeLayer(method, routePath) {
  return router.stack.find((l) => l.route && l.route.path === routePath && l.route.methods[method]);
}

function invoke(method, routePath, { params = {}, body, actor = { techRole: 'admin', technicianId: 'admin-1' } } = {}) {
  const layer = routeLayer(method, routePath);
  const handler = layer.route.stack[layer.route.stack.length - 1].handle;
  const res = {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.body = payload; return this; },
  };
  return new Promise((resolve, reject) => {
    handler({ params, body, query: {}, ...actor }, res, (err) => (err ? reject(err) : resolve(res)))
      .then(() => resolve(res))
      .catch(reject);
  });
}

const params = { serviceId: 'visit-1' };

// A scripted db: scheduled_services -> the owning row (assertRecapOwnership).
const dbWithOwner = (technician_id, calls = []) => (table) => {
  calls.push(table);
  const chain = {};
  for (const m of ['where', 'select', 'leftJoin']) chain[m] = () => chain;
  chain.first = async () => (table === 'scheduled_services' ? { id: 'visit-1', technician_id, status: 'confirmed', scheduled_date: require('../utils/datetime-et').etDateString(new Date()), service_type: 'Termite Trenching Service' } : null);
  return chain;
};

describe.each([
  ['termite-treatment', 'buildTermiteTreatmentFastContext', 'not_termite_treatment'],
  ['termite-inspection', 'buildTermiteInspectionFastContext', 'not_termite_inspection'],
  ['rodent-trapping', 'buildRodentTrappingFastContext', 'not_rodent_trapping'],
  ['mosquito', 'buildMosquitoFastContext', 'not_mosquito'],
])('GET %s/fast-context', (segment, builder, otherType) => {
  const FAST = `/:serviceId/${segment}/fast-context`;
  const build = contexts[builder];

  afterEach(() => {
    mockDbCurrent = null;
    build.mockReset();
  });

  test('is registered on the router after the router-level auth', () => {
    const layer = routeLayer('get', FAST);
    expect(layer).toBeTruthy();
    const authIdx = router.stack.findIndex((l) => !l.route && l.name === 'adminAuthenticate');
    expect(authIdx).toBeGreaterThan(-1);
    expect(router.stack.indexOf(layer)).toBeGreaterThan(authIdx);
  });

  test('the owning technician gets the context under {enabled:true}', async () => {
    mockDbCurrent = dbWithOwner('tech-1');
    build.mockResolvedValue({ ok: true, eligible: true, reason: null, service: { id: 'visit-1' }, products: [], wrapUp: true });
    const res = await invoke('get', FAST, { params, actor: { techRole: 'technician', technicianId: 'tech-1' } });
    expect(res.statusCode).toBe(200);
    expect(res.body).toMatchObject({ enabled: true, eligible: true, reason: null, service: { id: 'visit-1' }, products: [], wrapUp: true });
    expect(build).toHaveBeenCalledWith('visit-1');
  });

  test("a technician cannot read another technician's visit", async () => {
    mockDbCurrent = dbWithOwner('tech-2');
    const res = await invoke('get', FAST, { params, actor: { techRole: 'technician', technicianId: 'tech-1' } });
    expect(res.statusCode).toBe(403);
    expect(build).not.toHaveBeenCalled();
  });

  test('an admin reads any visit; an ineligible visit is a 200 with its reason', async () => {
    mockDbCurrent = dbWithOwner('tech-2');
    build.mockResolvedValue({ ok: true, eligible: false, reason: 'grouped_visit', service: { id: 'visit-1' } });
    const res = await invoke('get', FAST, { params });
    expect(res.statusCode).toBe(200);
    expect(res.body).toMatchObject({ enabled: true, eligible: false, reason: 'grouped_visit', service: { id: 'visit-1' } });
  });

  test('a visit whose completion profile is another type is refused with a 409', async () => {
    mockDbCurrent = dbWithOwner('tech-1');
    build.mockResolvedValue({ ok: false, reason: otherType });
    const res = await invoke('get', FAST, { params });
    expect(res.statusCode).toBe(409);
    expect(res.body).toEqual({ error: otherType, code: otherType });
  });

  test('a visit that disappears is 404', async () => {
    mockDbCurrent = dbWithOwner('tech-1');
    build.mockResolvedValue({ ok: false, reason: 'not_found' });
    const res = await invoke('get', FAST, { params });
    expect(res.statusCode).toBe(404);
    expect(res.body).toEqual({ error: 'not_found', code: 'not_found' });
  });
});
