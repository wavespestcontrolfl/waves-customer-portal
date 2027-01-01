process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';
process.env.ESTIMATE_DOC_PIN_SECRET = 'test-doc-pin-secret';

// The Bed Weed Control plan on the customer estimate (GET /:token/data, GATE_BED_WEEDS): its own section, one price a visit 6 times a
// year, the WaveGuard % taken once and never under $79, and every total on the page the same as the saved one. Built by the real
// engine and mapper, served by the real route.
jest.mock('../models/db', () => {
  const mock = jest.fn();
  mock.fn = { now: jest.fn(() => 'NOW') };
  mock.raw = jest.fn((sql) => sql);
  return mock;
});
jest.mock('../services/estimate-proposal-billing', () => {
  const actual = jest.requireActual('../services/estimate-proposal-billing');
  return {
    ...actual,
    resolveProposalBillingContext: jest.fn(async (estimate) => ({ billsPerApplication: true, livePricing: await actual.resolveLivePricing(estimate) })),
  };
});
jest.mock('../services/property-lookup/lookup-cache', () => ({
  getCachedLookup: jest.fn().mockResolvedValue(null),
}));
jest.mock('../services/estimate-membership-context', () => ({
  buildEstimateMembershipContext: jest.fn().mockResolvedValue(null),
  publicMembershipView: jest.fn((snapshot) => snapshot ?? null),
}));
jest.mock('../services/estimate-deposits', () => ({
  ensureDepositSatisfied: jest.fn(),
  resolveDepositPolicyForEstimate: jest.fn().mockResolvedValue({ enforced: false, required: false, slotRequired: false }),
  computeDepositAmount: jest.fn(() => 0),
  pendingDepositCredit: jest.fn(),
  consumeDepositCredit: jest.fn(),
  refundUnconsumedDeposits: jest.fn(),
}));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const express = require('express');
const db = require('../models/db');
const estimatePublicRouter = require('../routes/estimate-public');

let dbRows = {};
function chainFor(result) {
  const chain = {
    where: jest.fn(() => chain),
    whereIn: jest.fn(() => chain),
    whereNull: jest.fn(() => chain),
    whereNotIn: jest.fn(() => chain),
    whereNotNull: jest.fn(() => chain),
    whereRaw: jest.fn(() => chain),
    andWhere: jest.fn(() => chain),
    orWhere: jest.fn(() => chain),
    orWhereRaw: jest.fn(() => chain),
    leftJoin: jest.fn(() => chain),
    select: jest.fn(() => chain),
    orderBy: jest.fn(() => chain),
    limit: jest.fn(() => chain),
    first: jest.fn().mockResolvedValue(Array.isArray(result) ? result[0] : result),
    update: jest.fn(async () => 1),
    insert: jest.fn().mockResolvedValue([1]),
    // Awaiting a builder yields the rows (customer_properties is read as a list).
    then: Array.isArray(result) ? (resolve, reject) => Promise.resolve(result).then(resolve, reject) : undefined,
  };
  return chain;
}
db.mockImplementation((table) => chainFor(dbRows[table]));


const { generateEstimate } = require('../services/pricing-engine/estimate-engine');
const mapper = require('../services/pricing-engine/v1-legacy-mapper');

const PROPERTY = { homeSqFt: 2200, stories: 1, lotSqFt: 12000, lawnSqFt: 4000, propertyType: 'single_family' };
const PROPERTIES = [{ id: 'prop-a', customer_id: 'cust-synthetic-1', active: true, is_primary: true }];

// A unique id per scenario: the route caches the pricing bundle by estimate id.
let seq = 0;
function estimateRowFor(services) {
  seq += 1;
  const input = { ...PROPERTY, services };
  const result = mapper.mapV1ToLegacyShape(generateEstimate(input));
  return {
    id: `est-bed-weed-plan-${seq}`, token: 'bedweedplantoken', status: 'sent', sent_at: null, viewed_at: null,
    customer_id: 'cust-synthetic-1',
    expires_at: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
    customer_name: 'Pat Tester', customer_phone: null, customer_email: null, category: 'RESIDENTIAL',
    address: '123 Trust Ln, Bradenton, FL 34203', satellite_url: null, waveguard_tier: result.recurring.waveGuardTier || 'Bronze', bill_by_invoice: false,
    service_interest: 'Bed weeds',
    monthly_total: result.recurring.monthlyTotal, annual_total: result.recurring.annualTotal, onetime_total: result.oneTime.total,
    estimate_data: { result, engineInputs: input },
  };
}
async function withServer(fn) {
  const app = express();
  app.use(express.json());
  app.use('/estimates', estimatePublicRouter);
  app.use((err, _req, res, _next) => { res.status(err.status || 500).json({ error: err.message }); });
  const server = app.listen(0);
  try { return await fn(`http://127.0.0.1:${server.address().port}`); } finally { server.close(); }
}
const getData = (baseUrl, query = '') => fetch(`${baseUrl}/estimates/bedweedplantoken/data${query}`).then((r) => r.json());

const pageFor = async (services) => {
  const estimate = estimateRowFor(services);
  dbRows = { estimates: estimate, customer_properties: PROPERTIES, customers: { lawn_type: null } };
  return { estimate, pricing: (await withServer(getData)).pricing };
};
const sectionOf = (pricing) => pricing.services.find((section) => section.key === 'bed_weed_control');
const PEST = { pest: { frequency: 'quarterly' } };
const THREE = { ...PEST, mosquito: { tier: 'monthly12' }, lawn: { track: 'st_augustine', tier: 'enhanced' } };

beforeEach(() => { process.env.GATE_BED_WEEDS = 'true'; });
afterEach(() => { delete process.env.GATE_BED_WEEDS; });
jest.setTimeout(60000);

test.each([
  ['alone', {}, 2000, 89, 534],
  ['beside pest, one plan, no percent', PEST, 3500, 119, 714],
  ['beside three plans, 15% off', THREE, 3500, 101.15, 606.9],
  ['beside three plans, held at the $79 minimum', THREE, 2000, 79, 474],
])('%s', async (_name, others, areaSqFt, perVisit, annual) => {
  const { estimate, pricing } = await pageFor({ ...others, bedWeedControl: { areaSqFt } });
  const section = sectionOf(pricing);
  expect(section).toMatchObject({ label: 'Bed Weed Control', isRecurring: true, isPest: false, waveGuardTierEligible: false, excludeFromPctDiscount: true });
  expect(section.frequencies).toHaveLength(1);
  expect(section.frequencies[0]).toMatchObject({ perTreatment: perVisit, visitsPerYear: 6, billedPerApplication: true });
  expect(section.frequencies[0].annual).toBeCloseTo(annual, 0); // monthly x 12, as every plan shows it; the visit price above is exact
  // The page's own total, worked out again from the rows, is the saved one.
  expect(pricing.frequencies[0].annual).toBeCloseTo(estimate.annual_total, 0);
});

test('alone, the page sends its own 6-visit schedule on accept, never the pest one', async () => {
  const { pricing } = await pageFor({ bedWeedControl: { areaSqFt: 900 } });
  expect(pricing.frequencies.map((entry) => entry.key)).toEqual(['bimonthly']);
  expect(JSON.stringify(pricing.frequencies)).not.toMatch(/pest/i);
});

test('the page shows the size of the beds the price comes from', () => {
  const payload = estimatePublicRouter.buildWaveGuardIntelligencePayload;
  const beds = { service: 'bed_weed_control', name: 'Bed Weed Control', areaSqFt: 1800, visitsPerYear: 6 };
  const tiles = (services) => payload({}, { result: { recurring: { services } } }).metrics;
  expect(tiles([beds])).toContainEqual({ label: 'Landscape beds', value: '1,800 sq ft' });
  expect(JSON.stringify(tiles([{ ...beds, areaSqFt: null }]))).not.toMatch(/Landscape beds/);
});
