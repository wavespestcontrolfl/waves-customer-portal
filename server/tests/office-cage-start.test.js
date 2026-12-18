/**
 * Office starting size for a county-measured pool cage
 * (GATE_CAGE_START_MEDIUM, owner 2026-11-17 "both").
 *
 * What these cases guard:
 *  - gate off, the call-agent draft's profile is the SAME object and the
 *    estimate tool gets no hint (every output as before);
 *  - gate on, a county cage of 601-2,000 sq ft starts at Medium in the two
 *    office tools, a cage over 2,000 sq ft keeps its size, and the call-agent
 *    draft drops a cage on a home with no decided pool;
 *  - the lookup's own profile is never changed (the website quote's manual
 *    hold, the website-lead draft and the customer price assistant read it);
 *  - buildEngineInput itself is untouched, so the tech estimate tool and the
 *    moving re-price price the lookup's size with the gate on;
 *  - the pipeline really applies the rule: one case drives runDraftPipeline
 *    (dry run) and reads what reached the pricing engine.
 *
 * All fixtures synthetic.
 */

jest.mock('../models/db', () => {
  const db = () => ({
    where() { return this; },
    whereRaw() { return this; },
    whereNull() { return this; },
    orderBy() { return this; },
    select() { return this; },
    limit() { return this; },
    async first() { return null; },
    async update() { return 1; },
  });
  db.transaction = async (cb) => cb(db);
  db.raw = () => ({});
  return db;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const mockLookup = jest.fn();
jest.mock('../routes/property-lookup-v2', () => ({
  performPropertyLookup: (...args) => mockLookup(...args),
}));

const mockComposeIntent = jest.fn();
jest.mock('../services/estimator-engine/intent-composer', () => ({
  composeIntent: (...args) => mockComposeIntent(...args),
}));

const mockGenerateEstimate = jest.fn();
jest.mock('../services/pricing-engine', () => ({
  generateEstimate: (...args) => mockGenerateEstimate(...args),
}));

jest.mock('../services/estimator-engine/context-builder', () => ({
  buildCallContext: jest.fn(),
  existingDraftForCall: jest.fn(async () => null),
}));

jest.mock('../services/estimator-engine/draft-builder', () => ({
  ...jest.requireActual('../services/estimator-engine/draft-builder'),
  compsBand: async () => null,
  calibrationWarnings: async () => [],
  createDraftEstimate: jest.fn(),
}));

jest.mock('../services/estimator-engine/commercial-proposal', () => ({
  commercialProposalsEnabled: () => false,
  maybeBuildCommercialProposalDraft: jest.fn(),
}));

jest.mock('../services/notification-service', () => ({
  notifyAdmin: () => Promise.resolve({ id: 'bell-1' }),
}));

const {
  officeCageStartSize,
  agentDraftCageProfile,
  stampEstimateToolCageStart,
  customerCageHold,
  seededCageFeatures,
} = require('../services/property-lookup/office-cage-start');
const { runDraftPipeline } = require('../services/estimator-engine');
const { buildEngineInput } = require('../services/estimator-engine/draft-builder');
const { SQFT_SOURCES } = require('../services/estimator-engine/source-arbitration');
// The index module is mocked for the pipeline case; the real engine prices
// the mapping cases through its own file.
const { generateEstimate: priceForReal } = require('../services/pricing-engine/estimate-engine');

const TWO_SIZES = 'GATE_CAGE_TWO_SIZES';
let priorTwoSizes;
beforeAll(() => { priorTwoSizes = process.env[TWO_SIZES]; });
afterAll(() => {
  // process.env persists across files on one worker — restore, never leak.
  if (priorTwoSizes === undefined) delete process.env[TWO_SIZES];
  else process.env[TWO_SIZES] = priorTwoSizes;
});
beforeEach(() => { delete process.env[TWO_SIZES]; });

const ADDRESS = '123 Example St, Testville, FL 34200';
// The lookup's own sizes for these areas (classifyPoolCageSize).
const cagedHome = (sqft, size, over = {}) => ({ pool: 'YES', poolCage: 'YES', poolCageSize: size, poolCageSqft: sqft, ...over });

describe('officeCageStartSize', () => {
  test('always on (when two-sizes is off): Medium from over 600 sq ft through 2,000 sq ft, and only there', () => {
    expect(officeCageStartSize(cagedHome(600, 'MEDIUM'))).toBeNull();
    expect(officeCageStartSize(cagedHome(601, 'LARGE'))).toBe('MEDIUM');
    expect(officeCageStartSize(cagedHome(1300, 'OVERSIZED'))).toBe('MEDIUM');
    expect(officeCageStartSize(cagedHome(2000, 'OVERSIZED'))).toBe('MEDIUM');
    expect(officeCageStartSize(cagedHome(2001, 'OVERSIZED'))).toBeNull();
    expect(officeCageStartSize(cagedHome(250, 'SMALL'))).toBeNull();
  });

  test('a cage sized from the satellite image has no county area and keeps its size', () => {
    expect(officeCageStartSize(cagedHome(null, 'LARGE'))).toBeNull();
    expect(officeCageStartSize(null)).toBeNull();
  });
});

describe('agentDraftCageProfile (the call-agent draft)', () => {
  test('a 601-2,000 sq ft cage starts at Medium and the lookup\'s profile is not changed', () => {
    const profile = cagedHome(812, 'LARGE', { shrubDensity: 'HEAVY' });
    const draft = agentDraftCageProfile(profile);
    expect(draft).toEqual({ ...profile, poolCageSize: 'MEDIUM' });
    expect(profile.poolCageSize).toBe('LARGE');
  });

  test('sizes the rule does not cover pass through as the same object', () => {
    for (const profile of [
      cagedHome(2400, 'OVERSIZED'),
      cagedHome(450, 'MEDIUM'),
      cagedHome(null, 'LARGE'),
      { pool: 'YES', poolCage: 'NO', poolCageSize: 'NONE' },
      null,
    ]) {
      expect(agentDraftCageProfile(profile)).toBe(profile);
    }
  });

  test('a cage with no decided pool is dropped, as the estimate tool does', () => {
    for (const pool of ['NO', 'POSSIBLE', 'UNKNOWN', undefined]) {
      const profile = cagedHome(704, 'LARGE', { pool });
      expect(agentDraftCageProfile(profile)).toEqual({ ...profile, poolCage: 'NO', poolCageSize: 'NONE' });
      expect(profile.poolCage).toBe('YES');
    }
  });
});

describe('GATE_CAGE_TWO_SIZES supersedes the Medium start', () => {
  test('on: no start size; the lookup\'s two-size answer stands', () => {
    process.env[TWO_SIZES] = 'true';
    expect(officeCageStartSize(cagedHome(1300, 'LARGE'))).toBeNull();
    expect(officeCageStartSize(cagedHome(812, 'MEDIUM'))).toBeNull();
    const profile = cagedHome(1300, 'LARGE');
    expect(agentDraftCageProfile(profile)).toBe(profile);
  });

  test('on: the draft still drops a cage on a home with no decided pool', () => {
    process.env[TWO_SIZES] = 'true';
    const noPool = cagedHome(704, 'MEDIUM', { pool: 'NO' });
    expect(agentDraftCageProfile(noPool)).toEqual({ ...noPool, poolCage: 'NO', poolCageSize: 'NONE' });
  });

  test('on: the estimate tool is told to offer two sizes, beside the profile', () => {
    process.env[TWO_SIZES] = 'true';
    const result = { enriched: cagedHome(1300, 'LARGE'), meta: { cache: 'miss' } };
    expect(stampEstimateToolCageStart(result)).toBe(result);
    expect(result.meta).toEqual({ cache: 'miss', poolCageTwoSizes: true });
    expect(result.enriched.poolCageSize).toBe('LARGE');
  });

  test('off or unset: no poolCageTwoSizes, and the 2,000 sq ft Medium start applies', () => {
    for (const value of [undefined, 'false', '1']) {
      if (value === undefined) delete process.env[TWO_SIZES]; else process.env[TWO_SIZES] = value;
      const result = { enriched: cagedHome(1300, 'OVERSIZED'), meta: {} };
      expect(stampEstimateToolCageStart(result).meta).toEqual({ poolCageStartSize: 'MEDIUM' });
    }
  });

  test('a whole-module feature-gates mock without the reader reads two-sizes as off (office start stays on)', () => {
    process.env[TWO_SIZES] = 'true';
    jest.isolateModules(() => {
      jest.doMock('../config/feature-gates', () => ({ isEnabled: () => false }));
      const isolated = require('../services/property-lookup/office-cage-start');
      const result = { enriched: cagedHome(1300, 'LARGE'), meta: {} };
      expect(isolated.stampEstimateToolCageStart(result).meta).toEqual({ poolCageStartSize: 'MEDIUM' });
    });
    jest.dontMock('../config/feature-gates');
  });
});

describe('customerCageHold (owner 2026-12-15: confirmed measured cages no longer force manual-quote hold)', () => {
  const legacy = (size) => ({ poolCageSize: 'MEDIUM', poolCageLegacySize: size });

  test('returns false for confirmed two-size lookups in both gate states', () => {
    for (const gate of [undefined, 'false', 'true']) {
      if (gate === undefined) delete process.env[TWO_SIZES]; else process.env[TWO_SIZES] = gate;
      for (const profile of [
        legacy('LARGE'), legacy('OVERSIZED'), legacy('MEDIUM'), legacy('SMALL'),
        { poolCageSqft: 750, poolCageSize: 'MEDIUM' },
        { poolCageSqft: 1200, poolCageSize: 'LARGE', poolCageLegacySize: 'OVERSIZED' },
        { poolCageSize: 'LARGE' },
        {}, null, undefined,
      ]) {
        expect(customerCageHold(profile)).toBe(false);
      }
    }
  });
});

describe('seededCageFeatures (an accepted estimate\'s saved cage replayed on a lookup miss)', () => {
  const seed = (size = 'medium', over = {}) => ({ pool: true, poolCage: true, poolCageSize: size, ...over });

  describe('gate on', () => {
    beforeEach(() => { process.env[TWO_SIZES] = 'true'; });

    test('confirmed matching areas (500/750 sf Medium, 1,200 sf Large) price cleanly without poolCageReview', () => {
      const med500 = seededCageFeatures(seed(), { poolCageSqft: 500 });
      expect(med500.poolCageSize).toBe('medium');
      expect(med500.poolCageReview).toBeUndefined();

      const med750 = seededCageFeatures(seed(), { poolCageSqft: 750 });
      expect(med750.poolCageSize).toBe('medium');
      expect(med750.poolCageReview).toBeUndefined();

      const large1200 = seededCageFeatures(seed('large'), { poolCageSqft: 1200 });
      expect(large1200.poolCageSize).toBe('large');
      expect(large1200.poolCageReview).toBeUndefined();

      const legacyLarge = seededCageFeatures(seed(), { poolCageLegacySize: 'LARGE' });
      expect(legacyLarge.poolCageSize).toBe('medium');
      expect(legacyLarge.poolCageReview).toBeUndefined();
    });

    test('saved Oversized stays held even with stored area evidence', () => {
      expect(seededCageFeatures(seed('oversized'), { poolCageSqft: 1200 })).toMatchObject({ poolCageSize: 'large', poolCageReview: true });
      expect(seededCageFeatures(seed('oversized'), { poolCageSqft: 500 })).toMatchObject({ poolCageSize: 'medium', poolCageReview: true });
    });

    test('no evidence is held, with the seed\'s size kept (unmeasured seed must not auto-price)', () => {
      expect(seededCageFeatures(seed(), null)).toMatchObject({ poolCageSize: 'medium', poolCageReview: true });
      expect(seededCageFeatures(seed('small'), undefined)).toMatchObject({ poolCageSize: 'small', poolCageReview: true });
      expect(seededCageFeatures(seed(), {})).toMatchObject({ poolCageSize: 'medium', poolCageReview: true });
    });

    // Stored evidence can be older than the saved size (a website quote stores the visitor's profile,
    // while its saved size came from the server re-read): conflicts in EITHER direction stay held.
    test('conflicting evidence in either direction (saved Large vs Medium, or saved Medium/Small vs 1,200 sf Large) stays held', () => {
      expect(seededCageFeatures(seed('large'), { poolCageLegacySize: 'MEDIUM' })).toMatchObject({ poolCageSize: 'medium', poolCageReview: true });
      expect(seededCageFeatures(seed('oversized'), { poolCageSqft: 500 })).toMatchObject({ poolCageSize: 'medium', poolCageReview: true });
      expect(seededCageFeatures(seed('LARGE'), { poolCageSqft: 500, poolCageLegacySize: 'MEDIUM' }).poolCageReview).toBe(true);
      expect(seededCageFeatures(seed('medium'), { poolCageSqft: 1200 })).toMatchObject({ poolCageSize: 'large', poolCageReview: true });
      expect(seededCageFeatures(seed('medium'), { poolCageLegacySize: 'OVERSIZED' })).toMatchObject({ poolCageSize: 'large', poolCageReview: true });
      expect(seededCageFeatures(seed('small'), { poolCageSqft: 1200 })).toMatchObject({ poolCageSize: 'large', poolCageReview: true });
      // Inferred lookup evidence with no county area also stays held.
      expect(seededCageFeatures(seed('medium'), { poolCageSize: 'MEDIUM', poolCageSizeInferred: true })).toMatchObject({ poolCageReview: true });
    });

    test('a legacy key with no usable value is not evidence, so a person quotes', () => {
      expect(seededCageFeatures(seed(), { poolCageLegacySize: null })).toMatchObject({ poolCageSize: 'medium', poolCageReview: true });
    });

    test('no cage, or no size: the features come back unchanged', () => {
      const noCage = seed('medium', { poolCage: false });
      expect(seededCageFeatures(noCage, null)).toBe(noCage);
      const noSize = { poolCage: true };
      expect(seededCageFeatures(noSize, null)).toBe(noSize);
      expect(seededCageFeatures(null, null)).toBeNull();
    });

    test('a seeded poolCageReview is never removed', () => {
      expect(seededCageFeatures(seed('medium', { poolCageReview: true }), { poolCageSqft: 500 }).poolCageReview).toBe(true);
    });
  });

  describe('gate off (rollback)', () => {
    test('a seed written under two sizes prices its four-size answer, and saved Large with 1,200 sf Oversized evidence reconstructs to oversized', () => {
      const out = seededCageFeatures(seed(), { poolCageSqft: 750, poolCageLegacySize: 'LARGE' });
      expect(out.poolCageSize).toBe('large');
      expect(out.poolCageReview).toBeUndefined();

      const savedLargeWithOversized = seededCageFeatures(seed('large'), { poolCageSqft: 1200, poolCageLegacySize: 'OVERSIZED' });
      expect(savedLargeWithOversized.poolCageSize).toBe('oversized');
      const savedLargeAreaOnly = seededCageFeatures(seed('large'), { poolCageSqft: 1200 });
      expect(savedLargeAreaOnly.poolCageSize).toBe('oversized');
    });

    test('a saved Large with conflicting/missing evidence stays held via poolCageReview; confirmed 750 sf Large and saved Oversized preserve their rules', () => {
      const large = seed('large');
      expect(seededCageFeatures(large, { poolCageLegacySize: 'MEDIUM' })).toMatchObject({ poolCageSize: 'large', poolCageReview: true });
      expect(seededCageFeatures(large, null)).toMatchObject({ poolCageSize: 'large', poolCageReview: true });
      expect(seededCageFeatures(large, { poolCageSqft: 750 })).toBe(large);
      const oversized = seed('oversized');
      expect(seededCageFeatures(oversized, { poolCageSqft: 500, poolCageLegacySize: 'MEDIUM' })).toBe(oversized);
      // Explicit inferred evidence with no measured area stays held on rollback too.
      expect(seededCageFeatures(seed('medium'), { poolCageSize: 'MEDIUM', poolCageSizeInferred: true }))
        .toMatchObject({ poolCageSize: 'medium', poolCageReview: true });
    });

    test('a null legacy key alone, gate-off-era evidence (area, no key) and null evidence are unchanged', () => {
      const features = seed();
      expect(seededCageFeatures(features, { poolCageLegacySize: null })).toBe(features);
      expect(seededCageFeatures(features, { poolCageSqft: 750 })).toBe(features);
      expect(seededCageFeatures(features, null)).toBe(features);
    });
  });
});

describe('stampEstimateToolCageStart (the estimate tool\'s first fill)', () => {
  test('the hint sits beside the profile and the profile keeps the lookup\'s size', () => {
    const result = { enriched: cagedHome(1300, 'OVERSIZED'), meta: { cache: 'miss' } };
    expect(stampEstimateToolCageStart(result)).toBe(result);
    expect(result.meta).toEqual({ cache: 'miss', poolCageStartSize: 'MEDIUM' });
    expect(result.enriched.poolCageSize).toBe('OVERSIZED');
  });

  test('a cage outside the rule: no hint', () => {
    const large = { enriched: cagedHome(2400, 'OVERSIZED'), meta: {} };
    expect(stampEstimateToolCageStart(large).meta).toEqual({});
    expect(stampEstimateToolCageStart({ enriched: null, meta: {} }).meta).toEqual({});
  });
});

describe('pricing', () => {
  const facts = () => ({
    home: { value: 2100, source: SQFT_SOURCES.COUNTY_ASSESSED, confidence: 'high', rejected: [] },
    lot: { value: 9000, source: SQFT_SOURCES.COUNTY_ASSESSED, confidence: 'high', rejected: [] },
    newConstruction: false,
    tenant: false,
  });
  const intent = () => ({
    decision: 'draft', is_commercial: false, category: 'RESIDENTIAL', address: ADDRESS,
    services: { pest: { frequency: 'quarterly' } },
  });
  const pestLine = (lookupEnriched) => priceForReal(buildEngineInput({ intent: intent(), propertyFacts: facts(), context: {}, lookupEnriched }))
    .lineItems.find((l) => l.service === 'pest_control');
  const CAGE_REASONS = ['large_pool_cage', 'oversized_pool_cage', 'pest_large_or_oversized_pool_cage'];
  const cageReasons = (line) => (line.manualReviewReasons || []).filter((r) => CAGE_REASONS.includes(r));

  test('the draft prices the cage at Medium, below the Large rate, with no large-cage review reason', () => {
    const rawLookup = pestLine(cagedHome(812, 'LARGE'));
    expect(rawLookup.poolCageSize).toBe('large');
    expect(cageReasons(rawLookup)).toEqual([]);

    const after = pestLine(agentDraftCageProfile(cagedHome(812, 'LARGE')));
    const handSetMedium = pestLine(cagedHome(812, 'MEDIUM'));
    expect(after.poolCageSize).toBe('medium');
    expect(cageReasons(after)).toEqual([]);
    expect(after.perApp).toBe(handSetMedium.perApp);
    expect(after.perApp).toBeLessThan(rawLookup.perApp);
  });

  test('a cage on a home with no decided pool is not priced', () => {
    const noPool = cagedHome(704, 'LARGE', { pool: 'NO' });
    const after = pestLine(agentDraftCageProfile(noPool));
    const noCage = pestLine({ pool: 'NO', poolCage: 'NO', poolCageSize: 'NONE' });
    expect(after.poolCageSize).toBe('none');
    expect(after.perApp).toBe(noCage.perApp);
  });

  test('buildEngineInput itself is untouched (tech estimate tool, moving re-price)', () => {
    const input = buildEngineInput({ intent: intent(), propertyFacts: facts(), context: {}, lookupEnriched: cagedHome(812, 'LARGE') });
    expect(input.features).toMatchObject({ pool: true, poolCage: true, poolCageSize: 'large' });
    const noPool = buildEngineInput({ intent: intent(), propertyFacts: facts(), context: {}, lookupEnriched: cagedHome(704, 'LARGE', { pool: 'NO' }) });
    expect(noPool.features).toMatchObject({ pool: false, poolCage: true, poolCageSize: 'large' });
  });
});

describe('the call-agent pipeline applies the rule', () => {
  const ORIGIN = {
    channel: 'call',
    noun: 'call',
    threadKey: null,
    strings: {
      redTitle: 'RED-TITLE',
      redBody: (label, reasons) => `RED-BODY ${label} (${reasons})`,
      composerFailBody: (label) => `FAIL ${label}`,
      errorBody: 'ERROR',
      blockedTitle: 'BLOCKED-TITLE',
      blockedBody: (label) => `BLOCKED ${label}`,
      proposalTitle: 'PROPOSAL-TITLE',
      proposalBody: (label) => `PROPOSAL-BODY ${label}`,
    },
  };
  const run = () => runDraftPipeline({
    context: {
      call: { id: 'call-1', twilio_call_sid: 'CA-cage-1' },
      phone: '+19410000000',
      lead: { id: 'lead-1', address: ADDRESS },
      leadIsForThisCall: true,
      customer: null,
      customerPhoneAmbiguous: false,
      extraction: {},
      transcript: 'Caller: hi, I am looking for pest control at my house.',
    },
    origin: ORIGIN,
    result: { lane: null, created: false },
    dryRun: true,
    quotePromised: true,
  });
  const lookupReturns = (cage) => mockLookup.mockResolvedValue({
    propertyRecord: { formattedAddress: ADDRESS, squareFootage: 2100, lotSize: 9000, stories: 1, unitCount: 1, _source: 'ai' },
    enriched: { category: 'RESIDENTIAL', isCommercial: false, fieldVerifyFlags: [], ...cage },
    meta: { cache: 'miss' },
  });
  const pricedFeatures = async () => {
    await run();
    expect(mockGenerateEstimate).toHaveBeenCalledTimes(1);
    return mockGenerateEstimate.mock.calls[0][0].features;
  };

  beforeEach(() => {
    jest.clearAllMocks();
    mockComposeIntent.mockResolvedValue({
      intent: {
        decision: 'draft', skip_reason: null, customer_name: 'Test Caller', customer_phone: '+19410000000',
        address: ADDRESS, category: 'RESIDENTIAL', is_commercial: false, commercial_risk_type: null, commercial_subtype: null,
        services: { pest: { frequency: 'quarterly' } }, service_interest_label: 'Pest Control',
        evidence: [{ decision: 'recurring pest', quote: 'looking for pest control at my house', speaker: 'caller' }],
        constraint_flags: [], uncertainties: [], confidence: 'high',
      },
      model: 'test-composer',
    });
    mockGenerateEstimate.mockImplementation(() => ({
      summary: {},
      lineItems: [{ service: 'pest_control', monthly: 39, annual: 468, pricingConfidence: 'high' }],
    }));
  });

  test('the cage reaches the pricing engine at Medium', async () => {
    lookupReturns(cagedHome(812, 'LARGE'));
    expect(await pricedFeatures()).toMatchObject({ pool: true, poolCage: true, poolCageSize: 'medium' });
  });

  test('a cage with no decided pool does not reach the pricing engine', async () => {
    lookupReturns(cagedHome(704, 'LARGE', { pool: 'NO' }));
    const features = await pricedFeatures();
    expect(features).toMatchObject({ pool: false, poolCage: false });
    expect(features.poolCageSize).toBeUndefined();
  });
});
