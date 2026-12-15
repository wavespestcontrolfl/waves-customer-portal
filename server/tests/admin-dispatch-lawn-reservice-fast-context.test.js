/**
 * GET /admin/dispatch/:serviceId/lawn-reservice/fast-context (lawn re-service
 * Fast Complete; no per-tech flag).
 *
 *  - A technician only reads their own visit; admins read any.
 *  - Returns the context builder's body under {enabled:true}; a missing
 *    visit is 404, a visit that is not a lawn re-service is a 409 refusal, and
 *    an otherwise ineligible visit is a 200 with its reason.
 *  - The route is registered behind the router-level tech-or-admin auth.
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
jest.mock('../services/lawn-reservice-fast-context', () => ({ buildLawnReserviceFastContext: jest.fn() }));

const router = require('../routes/admin-dispatch');
const { buildLawnReserviceFastContext } = require('../services/lawn-reservice-fast-context');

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

const FAST = '/:serviceId/lawn-reservice/fast-context';
const params = { serviceId: 'visit-1' };

// A scripted db: scheduled_services -> the owning row (assertRecapOwnership).
const dbWithOwner = (technician_id, calls = []) => (table) => {
  calls.push(table);
  const chain = {};
  for (const m of ['where', 'select', 'leftJoin']) chain[m] = () => chain;
  chain.first = async () => (table === 'scheduled_services' ? { id: 'visit-1', technician_id, status: 'confirmed', scheduled_date: require('../utils/datetime-et').etDateString(new Date()), service_type: 'Lawn Care Re-Service' } : null);
  return chain;
};

describe('GET lawn-reservice/fast-context', () => {
  afterEach(() => {
    mockDbCurrent = null;
    buildLawnReserviceFastContext.mockReset();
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
    buildLawnReserviceFastContext.mockResolvedValue({ ok: true, eligible: true, reason: null, service: { id: 'visit-1' }, customerRequest: null, products: [], lastVisit: null });
    const res = await invoke('get', FAST, { params, actor: { techRole: 'technician', technicianId: 'tech-1' } });
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({ enabled: true, eligible: true, reason: null, service: { id: 'visit-1' }, customerRequest: null, products: [], lastVisit: null });
    expect(buildLawnReserviceFastContext).toHaveBeenCalledWith('visit-1');
  });

  test("a technician cannot read another technician's visit", async () => {
    mockDbCurrent = dbWithOwner('tech-2');
    const res = await invoke('get', FAST, { params, actor: { techRole: 'technician', technicianId: 'tech-1' } });
    expect(res.statusCode).toBe(403);
    expect(buildLawnReserviceFastContext).not.toHaveBeenCalled();
  });

  test('an admin reads any visit; an ineligible visit is a 200 with its reason', async () => {
    mockDbCurrent = dbWithOwner('tech-2');
    buildLawnReserviceFastContext.mockResolvedValue({ ok: true, eligible: false, reason: 'grouped_visit', service: { id: 'visit-1' } });
    const res = await invoke('get', FAST, { params });
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({ enabled: true, eligible: false, reason: 'grouped_visit', service: { id: 'visit-1' } });
  });

  test('a visit whose completion profile is not lawn_re_service is refused with a 409', async () => {
    mockDbCurrent = dbWithOwner('tech-1');
    buildLawnReserviceFastContext.mockResolvedValue({ ok: false, reason: 'not_lawn_re_service' });
    const res = await invoke('get', FAST, { params });
    expect(res.statusCode).toBe(409);
    expect(res.body).toEqual({ error: 'not_lawn_re_service', code: 'not_lawn_re_service' });
  });

  test('a visit that disappears is 404', async () => {
    mockDbCurrent = dbWithOwner('tech-1');
    buildLawnReserviceFastContext.mockResolvedValue({ ok: false, reason: 'not_found' });
    const res = await invoke('get', FAST, { params });
    expect(res.statusCode).toBe(404);
    expect(res.body).toEqual({ error: 'not_found', code: 'not_found' });
  });

  test('with Phase 1 and Undo Send live, returns lastTechHandoff without overwriting customerRequest and enforces Tech #2 30-day preview guard', async () => {
    const prevPhase1 = process.env.GATE_FAST_COMPLETE_PHASE1;
    const prevUndo = process.env.GATE_FAST_COMPLETE_UNDO_SEND;
    process.env.GATE_FAST_COMPLETE_PHASE1 = 'true';
    process.env.GATE_FAST_COMPLETE_UNDO_SEND = 'true';
    const handoffSpy = jest.spyOn(require('../services/closeout-handoff'), 'handoffContextField').mockResolvedValue({
      lastTechHandoff: { date: 'Nov 20', techName: 'Adam', summary: 'Spot treated dollarweed along driveway.' },
      customerRequest: { text: 'SHOULD NOT OVERWRITE', pests: [], quoted: true },
    });
    const newHireYmd = require('../utils/datetime-et').etDateString(new Date());
    mockDbCurrent = (table) => {
      const chain = {};
      for (const m of ['where', 'whereIn', 'select', 'leftJoin', 'orderBy']) chain[m] = () => chain;
      chain.first = async () => {
        if (table === 'scheduled_services') {
          return { id: 'visit-1', technician_id: 'tech-new', status: 'confirmed', scheduled_date: newHireYmd, service_type: 'Lawn Care Re-Service' };
        }
        if (table === 'technicians') {
          return { id: 'tech-new', role: 'technician', hire_date: newHireYmd, created_at: new Date().toISOString() };
        }
        return null;
      };
      return chain;
    };
    const originalCustomerRequest = { text: 'Weeds back near mailbox.', pests: ['Weeds'] };
    buildLawnReserviceFastContext.mockResolvedValue({
      ok: true,
      eligible: true,
      reason: null,
      service: { id: 'visit-1', customerId: 'cust-1', serviceType: 'Lawn Care Re-Service' },
      customerRequest: originalCustomerRequest,
      products: [],
      lastVisit: null,
    });
    try {
      const techRes = await invoke('get', FAST, { params, actor: { techRole: 'technician', technicianId: 'tech-new' } });
      expect(techRes.statusCode).toBe(200);
      expect(techRes.body.fastCompletePhase1).toBe(true);
      expect(techRes.body.lastTechHandoff).toEqual({ date: 'Nov 20', techName: 'Adam', summary: 'Spot treated dollarweed along driveway.' });
      expect(techRes.body.customerRequest).toEqual(originalCustomerRequest);
      expect(techRes.body.undoSend).toEqual(expect.objectContaining({
        enabled: true,
        acceptNew: true,
        holdSeconds: 60,
        directAllowed: false,
        serviceLine: 'lawn',
      }));

      const adminRes = await invoke('get', FAST, { params, actor: { techRole: 'admin', technicianId: 'admin-1' } });
      expect(adminRes.statusCode).toBe(200);
      expect(adminRes.body.undoSend.directAllowed).toBe(true);
    } finally {
      handoffSpy.mockRestore();
      if (prevPhase1 === undefined) delete process.env.GATE_FAST_COMPLETE_PHASE1;
      else process.env.GATE_FAST_COMPLETE_PHASE1 = prevPhase1;
      if (prevUndo === undefined) delete process.env.GATE_FAST_COMPLETE_UNDO_SEND;
      else process.env.GATE_FAST_COMPLETE_UNDO_SEND = prevUndo;
    }
  });
});
