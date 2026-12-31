// GET /api/admin/protocols/completion-actions on a December v13 visit: December is now zero-nitrogen Nutra-TECH 6 fl oz
// on every lawn (owner 2026-12-07), so neither 10-0-22 nor the retired Black Out 0-0-24 swap appears on completion chips.
jest.mock('../models/db', () => jest.fn());
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: jest.fn(), requireAdmin: jest.fn(), requireTechOrAdmin: jest.fn(),
}));
jest.mock('../services/lawn-protocol-operating-layer', () => ({
  getActiveLawnProtocol: jest.fn(),
  getProtocolWindowContext: jest.fn(),
  summarizeProtocolContext: jest.fn(),
  protocolReferenceSyncIssues: jest.fn(),
  lockDraftProtocol: jest.fn(),
}));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
const mockCheckLimits = jest.fn();
jest.mock('../services/application-limits', () => ({ checkLimits: (...args) => mockCheckLimits(...args) }));
const mockLoadActive = jest.fn();
jest.mock('../services/lawn-trouble-areas', () => ({
  propertyOf: jest.fn(async (knex, svc) => svc?.property_id || null),
  loadActive: (...args) => mockLoadActive(...args),
  loadActiveLargePatch: (...args) => mockLoadActive(...args),
}));

const db = require('../models/db');
const operatingLayer = require('../services/lawn-protocol-operating-layer');
const adminProtocolsRouter = require('../routes/admin-protocols');
const { LAWN_V13_VERSION } = require('../services/lawn-program');
const { DEC_FROM, DEC_K_PRODUCT } = require('../config/lawn-v13-trouble-product-swaps');

const NUTRA = 'LESCO Nutra-TECH T&O Micronutrient Package';
const JULY_BAG = 'LESCO Elite 0-0-50 AM 18% S SOP Turfgrass Granular Fertilizer';
const CATALOG = [
  { id: 'k50', name: JULY_BAG, aliases: [], analysis_n: 0, analysis_p: 0, analysis_k: 50, default_rate_per_1000: 2, rate_unit: 'lb' },
  { id: 'nt', name: NUTRA, aliases: [], analysis_n: 0, analysis_p: 0, analysis_k: 0, default_rate_per_1000: 6, rate_unit: 'fl oz' },
  { id: 't22', name: DEC_FROM, aliases: [], analysis_n: 10, analysis_p: 0, analysis_k: 22, default_rate_per_1000: 4.5, rate_unit: 'lb' },
  { id: 'bo', name: DEC_K_PRODUCT, aliases: [], analysis_n: 0, analysis_p: 0, analysis_k: 24, default_rate_per_1000: 4.1, rate_unit: 'lb' },
];
const V13_SUMMARY = {
  version: LAWN_V13_VERSION,
  products: [{ productId: 'nt', ratePer1000: 6, rateUnit: 'fl oz', defaultInPlan: true, gates: {} }],
};
const PROPERTY = '7a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';
const VISIT = '3f2c1d4e-5a6b-4c7d-8e9f-0a1b2c3d4e5f';
const GATES = ['GATE_LAWN_V13', 'GATE_LAWN_SPOT_RULES', 'GATE_LAWN_TREATMENT_GUIDE', 'GATE_LAWN_TROUBLE_AREAS', 'GATE_LAWN_SPOT_TARGET', 'GATE_LAWN_DEC_LARGE_PATCH_K'];
const handler = adminProtocolsRouter.stack.find((layer) => layer.route?.path === '/completion-actions' && layer.route.methods.get).route.stack[0].handle;

function readQuery(rows) {
  const query = {};
  for (const method of ['where', 'orWhereNull', 'whereIn', 'join', 'leftJoin', 'select', 'orderByRaw', 'orderBy']) query[method] = jest.fn(() => query);
  query.first = jest.fn(async () => rows[0] || null);
  query.catch = (onRejected) => Promise.resolve(rows).catch(onRejected);
  return query;
}
async function actions(query = {}) {
  const res = { json: jest.fn(), status: jest.fn() };
  res.status.mockReturnValue(res);
  const next = jest.fn();
  await handler({ query: { serviceType: 'Lawn Care', track: 'bermuda', month: '12', scheduledServiceId: VISIT, ...query } }, res, next);
  expect(next).not.toHaveBeenCalled();
  expect(res.status).not.toHaveBeenCalled();
  return JSON.parse(JSON.stringify(res.json.mock.calls[0][0]));
}
const namesOf = (body) => body.actions.map((action) => action.product?.name).filter(Boolean);

let visit;
beforeEach(() => {
  jest.clearAllMocks();
  visit = { id: VISIT, customer_id: 'cust-1', property_id: PROPERTY, scheduled_date: '2026-12-10', service_id: null, service_type: 'Lawn Care', recurring_pattern: null, recurring_interval_days: null };
  mockCheckLimits.mockReset().mockResolvedValue({ allowed: true, blocks: [], warnings: [] });
  mockLoadActive.mockReset().mockResolvedValue([{ id: 'a1', place: 'front', type: 'fungus' }]);
  for (const name of GATES) process.env[name] = 'true';
  operatingLayer.getProtocolWindowContext.mockResolvedValue({ protocol: { version: LAWN_V13_VERSION } });
  operatingLayer.summarizeProtocolContext.mockReturnValue(V13_SUMMARY);
  db.mockImplementation((table) => {
    if (table === 'equipment_calibrations as ec') return readQuery([{ id: 'cal', equipment_system_id: 'tank', system_name: 'Tank', system_type: 'tank', carrier_gal_per_1000: 1, tank_capacity_gal: 110, expires_at: '2099-01-01T00:00:00Z' }]);
    if (table === 'products_catalog') return readQuery(CATALOG);
    if (table === 'scheduled_services') return readQuery([visit]);
    return readQuery([]);
  });
});
afterEach(() => { for (const name of [...GATES, 'GATE_LAWN_COMPLETION_DEFAULTS', 'GATE_LAWN_PROPERTY_HISTORY']) delete process.env[name]; });

describe('/completion-actions on a December visit (zero-N Nutra-TECH)', () => {
  test.each(['bermuda', 'st_augustine', 'zoysia'])('%s: lists Nutra-TECH 6 fl oz with no amounts, never 10-0-22 or Black Out 0-0-24, and reads no trouble areas', async (track) => {
    const body = await actions({ track });
    expect(namesOf(body)).toContain(NUTRA);
    expect(namesOf(body)).not.toContain(DEC_FROM);
    expect(namesOf(body)).not.toContain(DEC_K_PRODUCT);
    expect(body.visit.objective).toMatch(/^N rate: 0 lb N\./);
    expect(body.note).toMatch(/takes its amounts from the visit plan/);
    for (const action of body.actions.filter((entry) => entry.product)) expect(action.product.defaultRatePer1000 ?? null).toBeNull();
    expect(mockLoadActive).not.toHaveBeenCalled();
  });
});

describe('/completion-actions on a July visit: the 0-0-50 is the 12-visit plan\'s alone', () => {
  test.each([['monthly', true], ['every_6_weeks', false], ['bimonthly', false]])('%s: potassium offered %s', async (recurring_pattern, offered) => {
    Object.assign(visit, { scheduled_date: '2027-07-14', recurring_pattern });
    const body = await actions({ month: '7' });
    expect(namesOf(body).includes(JULY_BAG)).toBe(offered);
    expect(/K rate: 0\.5 lb K/.test(body.visit.objective)).toBe(offered);
  });
});
