// POST /calculate-estimate for a REOPENED commercial estimate (options.reviseEstimateId):
// under GATE_COMMERCIAL_MANUAL_ONLY=true, previously auto-priced commercial recurring services
// stay auto-priced on revision previews while newly added commercial services route to manual_quote.

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
let mockStored = null;
jest.mock('../models/db', () => jest.fn(() => {
  const b = {};
  b.where = jest.fn(() => b);
  b.first = jest.fn(async () => mockStored);
  return b;
}));
jest.mock('../services/pricing-engine', () => ({
  ...jest.requireActual('../services/pricing-engine'),
  needsSync: () => false,
}));
jest.mock('../services/area-addon-limits', () => ({
  attachQuoteAreaAddOnHistory: async (_db, v1Input) => v1Input,
}));
jest.mock('../services/pricing-engine/trusted-catalog-pricing', () => ({
  withTrustedCatalogPricing: async (v1Input) => v1Input,
}));
jest.mock('../services/waveguard-existing-services', () => ({
  ...jest.requireActual('../services/waveguard-existing-services'),
  resolveCustomerQualifyingEvidence: jest.fn(async () => ({
    tierKeys: [], setupWaiverKeys: [], groupedEstimate: true, perPropertyStreetScope: null,
  })),
}));
jest.mock('../services/estimate-membership-context', () => ({
  ...jest.requireActual('../services/estimate-membership-context'),
  currentServiceTierOffer: jest.fn(),
}));
jest.mock('../services/customer-moves', () => {
  class MoveError extends Error {
    constructor(code, message, status = 400) { super(message); this.code = code; this.status = status; }
  }
  return { MoveError, verifyMoveForEstimate: jest.fn(async () => ({ id: 'move-1' })) };
});

const router = require('../routes/property-lookup-v2');

function invoke(body, techRole = 'admin') {
  const layer = router.stack.find((l) => l.route?.path === '/calculate-estimate' && l.route.methods.post);
  const handler = layer.route.stack[layer.route.stack.length - 1].handle;
  return new Promise((resolve) => {
    const res = {
      statusCode: 200,
      status(code) { this.statusCode = code; return this; },
      json(payload) { resolve({ status: this.statusCode, payload }); },
    };
    handler({ body, techRole }, res);
  });
}

const ESTIMATE_ID = '5d6e7f80-1a2b-4c3d-8e9f-0a1b2c3d4e5f';
const commercialQuote = (selectedServices = ['PEST'], options = {}, profile = {}) => ({
  profile: {
    homeSqFt: 2500,
    lotSqFt: 10000,
    stories: 1,
    propertyType: 'Commercial',
    ...profile,
  },
  selectedServices,
  options: {
    address: '400 Main St, Sarasota, FL 34236',
    pestFreq: 'monthly',
    commercialSubtype: 'office',
    ...options,
  },
});

const findRecurring = (payload, serviceKey) => (payload.recurring?.services || [])
  .find((item) => item.service === serviceKey || item.serviceKey === serviceKey);
const findManualSpec = (payload, serviceKey) => [
  ...(payload.specItems || []),
  ...(payload.oneTime?.specItems || []),
].find((item) => item.service === serviceKey);

const storedAutoPricedCommercialPest = () => ({
  status: 'sent',
  sent_at: '2026-11-25T12:00:00Z',
  pricing_authority: 'SERVER',
  estimate_data: JSON.stringify({
    engineResult: {
      lineItems: [{
        service: 'commercial_pest',
        commercialPricingMode: 'auto_estimate',
        quoteRequired: false,
        annual: 1440,
        monthly: 120,
      }],
    },
    result: {
      recurring: {
        services: [{
          service: 'commercial_pest',
          commercialPricingMode: 'auto_estimate',
          quoteRequired: false,
          annual: 1440,
          monthly: 120,
        }],
      },
    },
  }),
});

let prevGate;
beforeEach(() => {
  jest.clearAllMocks();
  mockStored = null;
  prevGate = process.env.GATE_COMMERCIAL_MANUAL_ONLY;
  process.env.GATE_COMMERCIAL_MANUAL_ONLY = 'true';
});

afterEach(() => {
  if (prevGate === undefined) delete process.env.GATE_COMMERCIAL_MANUAL_ONLY;
  else process.env.GATE_COMMERCIAL_MANUAL_ONLY = prevGate;
});

test('new commercial quote routes to manual_quote under GATE_COMMERCIAL_MANUAL_ONLY=true', async () => {
  const { status, payload } = await invoke(commercialQuote(['PEST']));
  expect(status).toBe(200);
  expect(findRecurring(payload, 'commercial_pest')).toBeUndefined();
  const pestManual = findManualSpec(payload, 'commercial_pest');
  expect(pestManual).toBeDefined();
  expect(pestManual.quoteRequired).toBe(true);
  expect(pestManual.commercialPricingMode).toBe('manual_quote');
});

test('reopened auto-priced commercial quote preserves retained commercial_pest and gates newly added commercial_lawn', async () => {
  mockStored = storedAutoPricedCommercialPest();
  const { status, payload } = await invoke(
    commercialQuote(['PEST', 'LAWN'], { reviseEstimateId: ESTIMATE_ID }),
  );
  expect(status).toBe(200);
  const pest = findRecurring(payload, 'commercial_pest');
  expect(pest).toBeDefined();
  expect(Number(pest.annual || pest.ann)).toBeGreaterThan(0);
  expect(findManualSpec(payload, 'commercial_pest')).toBeUndefined();

  expect(findRecurring(payload, 'commercial_lawn')).toBeUndefined();
  const lawnManual = findManualSpec(payload, 'commercial_lawn');
  expect(lawnManual).toBeDefined();
  expect(lawnManual.quoteRequired).toBe(true);
  expect(lawnManual.commercialPricingMode).toBe('manual_quote');
});

test('non-admin, malformed id, stored manual quote, and forged client flags cannot bypass GATE_COMMERCIAL_MANUAL_ONLY', async () => {
  mockStored = storedAutoPricedCommercialPest();
  const techRes = await invoke(
    commercialQuote(['PEST'], { reviseEstimateId: ESTIMATE_ID }),
    'technician',
  );
  expect(findRecurring(techRes.payload, 'commercial_pest')).toBeUndefined();
  expect(findManualSpec(techRes.payload, 'commercial_pest').quoteRequired).toBe(true);

  const badIdRes = await invoke(
    commercialQuote(['PEST'], { reviseEstimateId: 'not-a-uuid' }),
  );
  expect(findRecurring(badIdRes.payload, 'commercial_pest')).toBeUndefined();
  expect(findManualSpec(badIdRes.payload, 'commercial_pest').quoteRequired).toBe(true);

  mockStored = {
    status: 'sent',
    sent_at: '2026-12-03T01:00:00Z',
    pricing_authority: 'SERVER',
    estimate_data: JSON.stringify({
      engineResult: {
        lineItems: [{
          service: 'commercial_pest',
          commercialPricingMode: 'manual_quote',
          quoteRequired: true,
        }],
      },
    }),
  };
  const manualStoredRes = await invoke(
    commercialQuote(['PEST'], { reviseEstimateId: ESTIMATE_ID }),
  );
  expect(findRecurring(manualStoredRes.payload, 'commercial_pest')).toBeUndefined();
  expect(findManualSpec(manualStoredRes.payload, 'commercial_pest').quoteRequired).toBe(true);

  mockStored = null;
  const forgedRes = await invoke(
    commercialQuote(['PEST'], {
      legacyCommercialAutoPrice: true,
      legacyCommercialAutoPriceServices: ['commercial_pest'],
    }),
  );
  expect(findRecurring(forgedRes.payload, 'commercial_pest')).toBeUndefined();
  expect(findManualSpec(forgedRes.payload, 'commercial_pest').quoteRequired).toBe(true);
});
