// GATE_LAWN_DEC_LARGE_PATCH_K (owner 2026-10-23) on the lawn tank sheet (GET /api/admin/protocols/lawn-mix): a v13 December visit
// at a lawn with an ACTIVE mapped fungus area puts down LESCO Black Out 0-0-24 (4.125 lb per 1,000 from the 0.99 lb K2O target, noted
// as 4.1, 0 lb N) instead of the LESCO 10-0-22 (4.5 lb, 0.45 lb N); the yearly-limit read sees the swapped bag. Real handler and plan
// engine; synthetic fixtures.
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
// The trouble-area store: the property a visit works on, and its active areas.
const mockLoadActive = jest.fn();
jest.mock('../services/lawn-trouble-areas', () => ({
  propertyOf: jest.fn(async (knex, svc) => svc?.property_id || null),
  loadActive: (...args) => mockLoadActive(...args),
  // The rules ask for a LARGE PATCH area (loadActiveLargePatch); this store answers for it with the areas the test sets. The evidence itself
  // (the newest fungicide target at the place) is tested against real rows in lawn-v13-nov-large-patch-n.db.test.js and lawn-v13-dec-large-patch-k.plan.db.test.js.
  loadActiveLargePatch: (...args) => mockLoadActive(...args),
}));

const db = require('../models/db');
const operatingLayer = require('../services/lawn-protocol-operating-layer');
const adminProtocolsRouter = require('../routes/admin-protocols');
const { LAWN_V13_VERSION } = require('../services/lawn-program');
const { DEC_FROM, DEC_K_PRODUCT } = require('../config/lawn-v13-trouble-product-swaps');

const NUTRA = 'LESCO Nutra-TECH T&O Micronutrient Package';
const CATALOG = [
  { id: 'nt', name: NUTRA, aliases: [], analysis_n: 0, analysis_p: 0, analysis_k: 0, default_rate_per_1000: 6, rate_unit: 'fl oz', cost_per_unit: 1, cost_unit: 'fl oz' },
  { id: 't22', name: DEC_FROM, aliases: [], analysis_n: 10, analysis_p: 0, analysis_k: 22, default_rate_per_1000: 4.5, rate_unit: 'lb', cost_per_unit: 1, cost_unit: 'lb' },
  { id: 'bo', name: DEC_K_PRODUCT, aliases: [], analysis_n: 0, analysis_p: 0, analysis_k: 24, default_rate_per_1000: 4.1, rate_unit: 'lb', unit_size_oz: 800, best_price: 30.06 },
];
const V13_SUMMARY = {
  version: LAWN_V13_VERSION,
  products: [
    { productId: 'nt', ratePer1000: 6, rateUnit: 'fl oz', defaultInPlan: true, gates: {} },
    { productId: 't22', ratePer1000: null, rateUnit: 'lb_n', defaultInPlan: false, gates: { retired: true } },
    { productId: 'bo', ratePer1000: null, rateUnit: 'lb_k', defaultInPlan: false, gates: { retired: true } },
  ],
};
const PROPERTY = '7a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';
const VISIT = '3f2c1d4e-5a6b-4c7d-8e9f-0a1b2c3d4e5f';
const NOTE = 'Active large patch mapped: potassium-only bag, no nitrogen (4.125 lb per 1,000 sq ft = 0.99 lb K2O). Used in place of the LESCO 10-0-22.';
const GATES = ['GATE_LAWN_V13', 'GATE_LAWN_SPOT_RULES', 'GATE_LAWN_TREATMENT_GUIDE', 'GATE_LAWN_TROUBLE_AREAS', 'GATE_LAWN_SPOT_TARGET', 'GATE_LAWN_DEC_LARGE_PATCH_K'];
const NORMAL_LINE = `${DEC_FROM} \u2014 4.5 lb per 1,000 sq ft (0.45 lb N, 0.99 lb K2O), spreader`;

const handler = adminProtocolsRouter.stack.find((layer) => layer.route?.path === '/lawn-mix' && layer.route.methods.get).route.stack[0].handle;

function readQuery(rows) {
  const query = {};
  for (const method of ['where', 'orWhereNull', 'whereIn', 'join', 'select', 'orderByRaw', 'orderBy']) query[method] = jest.fn(() => query);
  query.first = jest.fn(async () => rows[0] || null);
  query.catch = (onRejected) => Promise.resolve(rows).catch(onRejected);
  return query;
}

async function lawnMix(query, track = 'bermuda') {
  const res = { json: jest.fn(), status: jest.fn() };
  res.status.mockReturnValue(res);
  const next = jest.fn();
  await handler({ query: { track, lawnSqft: '10000', ...query } }, res, next);
  expect(next).not.toHaveBeenCalled();
  return JSON.parse(JSON.stringify(res.json.mock.calls[0][0]));
}

const sheet = (extra = {}, track) => lawnMix({ month: '12', scheduledServiceId: VISIT, ...extra }, track);
const itemOf = (body, name) => body.items.find((item) => item.product?.name === name);
const selectedNames = (body) => body.selectedItems.map((item) => item.product?.name).filter(Boolean);
// The rate the limit reader was asked to judge for a product.
const limitRate = (id) => mockCheckLimits.mock.calls.find((call) => call[1] === id)?.[4]?.proposed?.ratePer1000;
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
    if (table === 'equipment_calibrations as ec') {
      return readQuery([{ id: 'cal', equipment_system_id: 'tank', system_name: 'Tank', system_type: 'tank', carrier_gal_per_1000: 1, tank_capacity_gal: 110, expires_at: '2099-01-01T00:00:00Z' }]);
    }
    if (table === 'products_catalog') return readQuery(CATALOG);
    if (table === 'product_aliases') return readQuery([]);
    if (table === 'scheduled_services') return readQuery([visit]);
    if (table === 'customer_turf_profiles') return readQuery([]);
    if (table === 'customers') return readQuery([]);
    throw new Error(`Unexpected table: ${table}`);
  });
});
afterEach(() => { for (const name of [...GATES, 'GATE_LAWN_COMPLETION_DEFAULTS', 'GATE_LAWN_PROPERTY_HISTORY']) delete process.env[name]; });

describe('December is zero-nitrogen Nutra-TECH on every lawn (owner 2026-12-07)', () => {
  test.each(['bermuda', 'st_augustine', 'zoysia'])('%s: December plans Nutra-TECH 6 fl oz (0 lb N), never 10-0-22 or Black Out 0-0-24, with no trouble-area read', async (track) => {
    const body = await sheet({}, track);
    expect(selectedNames(body)).toEqual([NUTRA]);
    expect(itemOf(body, NUTRA).jobMix).toMatchObject({ ratePer1000: 6, rateSource: 'protocol_rate', amount: 60, amountUnit: 'fl oz' });
    expect(itemOf(body, DEC_FROM)).toBeUndefined();
    expect(itemOf(body, DEC_K_PRODUCT)).toBeUndefined();
    expect(JSON.stringify(body)).not.toContain('activeLargePatchPotassium');
    expect(mockLoadActive).not.toHaveBeenCalled();
  });

  test('GATE_LAWN_DEC_LARGE_PATCH_K off or GATE_LAWN_V13 off: still no swap and no trouble-area read', async () => {
    delete process.env.GATE_LAWN_DEC_LARGE_PATCH_K;
    expect(selectedNames(await sheet())).toEqual([NUTRA]);
    delete process.env.GATE_LAWN_V13;
    expect(JSON.stringify(await sheet())).not.toContain('activeLargePatchPotassium');
    expect(mockLoadActive).not.toHaveBeenCalled();
  });
});
