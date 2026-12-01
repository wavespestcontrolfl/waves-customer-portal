/**
 * Estimator Engine — unit tests for the deterministic halves: intent schema
 * validation, property-fact source arbitration, engine-input mapping, totals
 * derivation, and lane classification. All fixtures are fully synthetic
 * (public repo — no real customer names, addresses, or call content).
 */

const { validateIntent } = require('../services/estimator-engine/intent-schema');
const {
  SQFT_SOURCES,
  resolvePropertyFacts,
  _private: arb,
} = require('../services/estimator-engine/source-arbitration');
const {
  LANES,
  buildEngineInput,
  deriveTotals,
  classifyLane,
  _private: draftPriv,
} = require('../services/estimator-engine/draft-builder');

// ── Fixtures (synthetic) ──────────────────────────────────────
const baseIntent = () => ({
  decision: 'draft',
  skip_reason: null,
  customer_name: 'Test Caller',
  customer_phone: '+19410000000',
  customer_email: 'test@example.com',
  address: '123 Example St, Testville, FL 34200',
  category: 'RESIDENTIAL',
  is_commercial: false,
  commercial_risk_type: null,
  commercial_subtype: null,
  services: { pest: { frequency: 'quarterly' } },
  service_interest_label: 'Quarterly Pest Control',
  evidence: [{ decision: 'pest quarterly', quote: 'looking for quarterly pest control', speaker: 'caller' }],
  constraint_flags: [],
  uncertainties: [],
  confidence: 'high',
});

const tenantExtraction = () => ({
  caller: { relationship_to_property: 'tenant' },
  property: { approximate_living_sqft: 1600, approximate_lot_size_acres: null },
});

// Mirrors the real _parcel meta: identity + lot + land-use only — building
// sqft/yearBuilt live on the merged record, subdivision on _raw.
const countyParcel = (overrides = {}) => ({
  county: 'Manatee',
  parcelId: '0000000000',
  lotSqft: 9000,
  landUseDescription: 'Single Family',
  ...overrides,
});

// ── Intent schema ─────────────────────────────────────────────
describe('intent schema', () => {
  test('accepts a well-formed draft intent', () => {
    expect(validateIntent(baseIntent()).valid).toBe(true);
  });

  test('rejects unknown service keys (manual-scope services stay out)', () => {
    const intent = baseIntent();
    intent.services = { wdo: {} };
    expect(validateIntent(intent).valid).toBe(false);
  });

  test('rejects price fields anywhere in the intent', () => {
    const intent = baseIntent();
    intent.monthly_total = 99;
    expect(validateIntent(intent).valid).toBe(false);
  });

  test('rejects out-of-vocabulary option values', () => {
    const intent = baseIntent();
    intent.services = { pest: { frequency: 'weekly' } };
    expect(validateIntent(intent).valid).toBe(false);
  });

  test('requires evidence array and confidence', () => {
    const intent = baseIntent();
    delete intent.evidence;
    expect(validateIntent(intent).valid).toBe(false);
  });

  test('a draft with EMPTY evidence fails (operator-verification contract)', () => {
    const intent = baseIntent();
    intent.evidence = [];
    expect(validateIntent(intent).valid).toBe(false);
  });

  test('category and is_commercial must agree', () => {
    const contradictory = baseIntent();
    contradictory.is_commercial = true; // category stays RESIDENTIAL
    expect(validateIntent(contradictory).valid).toBe(false);
    const agreeing = baseIntent();
    agreeing.is_commercial = true;
    agreeing.category = 'COMMERCIAL';
    expect(validateIntent(agreeing).valid).toBe(true);
  });

  test('live bee relocation is not an autonomous removal option', () => {
    const intent = baseIntent();
    intent.services = { stinging: { species: 'HONEY_BEE', tier: 2, removal: 'RELOCATE' } };
    expect(validateIntent(intent).valid).toBe(false);
  });

  test('a skip with empty evidence is still valid', () => {
    const intent = baseIntent();
    intent.decision = 'skip';
    intent.skip_reason = 'not a quote request';
    intent.services = {};
    intent.evidence = [];
    expect(validateIntent(intent).valid).toBe(true);
  });
});

// ── Source arbitration ────────────────────────────────────────
describe('sqft source arbitration', () => {
  test('commercial tenant with NO stated unit size never inherits the county building sqft', () => {
    const facts = resolvePropertyFacts({
      extraction: { caller: { relationship_to_property: 'tenant' }, property: {} },
      propertyRecord: { squareFootage: 8000, yearBuilt: 1998, _parcel: countyParcel({ landUseDescription: 'Multiple Unit Stores' }) },
      customer: null,
      isCommercial: true,
      subdivisionMedian: null,
    });
    expect(facts.home.value).toBeNull();
    expect(facts.home.source).toBe(SQFT_SOURCES.NONE);
    expect(facts.home.rejected[0].reason).toMatch(/no stated unit size/);
  });

  test('commercial tenant: caller-stated unit size outranks county building sqft', () => {
    const facts = resolvePropertyFacts({
      extraction: tenantExtraction(),
      propertyRecord: { squareFootage: 14000, yearBuilt: 1995, _parcel: countyParcel({ landUseDescription: 'Multiple Unit Stores' }) },
      customer: null,
      isCommercial: true,
      subdivisionMedian: null,
    });
    expect(facts.home.value).toBe(1600);
    expect(facts.home.source).toBe(SQFT_SOURCES.CALLER_STATED);
    expect(facts.home.rejected[0].source).toBe(SQFT_SOURCES.COUNTY_ASSESSED);
    expect(facts.tenant).toBe(true);
  });

  test('commercial non-tenant: county >3× caller-described space falls to caller', () => {
    const facts = resolvePropertyFacts({
      extraction: { caller: { relationship_to_property: 'owner' }, property: { approximate_living_sqft: 1500 } },
      propertyRecord: { squareFootage: 12000, yearBuilt: 1995, _parcel: countyParcel() },
      customer: null,
      isCommercial: true,
      subdivisionMedian: null,
    });
    expect(facts.home.value).toBe(1500);
    expect(facts.home.source).toBe(SQFT_SOURCES.CALLER_STATED);
  });

  test('residential: county-assessed wins; hard caller disagreement is flagged, not adopted', () => {
    const facts = resolvePropertyFacts({
      extraction: { property: { approximate_living_sqft: 4000 } },
      propertyRecord: { squareFootage: 2100, yearBuilt: 2005, _parcel: countyParcel() },
      customer: null,
      isCommercial: false,
      subdivisionMedian: null,
    });
    expect(facts.home.value).toBe(2100);
    expect(facts.home.source).toBe(SQFT_SOURCES.COUNTY_ASSESSED);
    expect(facts.home.disputed).toBe(true);
  });

  test('new construction: vacant county roll + subdivision median (n>=8) resolves', () => {
    const facts = resolvePropertyFacts({
      extraction: { property: {} },
      propertyRecord: {
        _parcel: countyParcel({ landUseDescription: 'Vacant Residential Platted (1554)' }),
      },
      customer: null,
      isCommercial: false,
      subdivisionMedian: { medianSqft: 1799, sampleCount: 268 },
    });
    expect(facts.home.value).toBe(1799);
    expect(facts.home.source).toBe(SQFT_SOURCES.SUBDIVISION_MEDIAN);
    expect(facts.newConstruction).toBe(true);
  });

  test('subdivision median with too few samples is NOT used', () => {
    const facts = resolvePropertyFacts({
      extraction: { property: {} },
      propertyRecord: {
        _parcel: countyParcel({ landUseDescription: 'Vacant Residential Platted' }),
      },
      customer: null,
      isCommercial: false,
      subdivisionMedian: { medianSqft: 2500, sampleCount: 3 },
    });
    expect(facts.home.source).toBe(SQFT_SOURCES.NONE);
    expect(facts.home.value).toBeNull();
  });

  test('lot: county parcel is authoritative even when the building is unassessed', () => {
    const facts = resolvePropertyFacts({
      extraction: { property: {} },
      propertyRecord: { _parcel: countyParcel({ lotSqft: 10578, landUseDescription: 'Vacant Residential Platted' }) },
      customer: null,
      isCommercial: false,
      subdivisionMedian: null,
    });
    expect(facts.lot.value).toBe(10578);
    expect(facts.lot.source).toBe(SQFT_SOURCES.COUNTY_ASSESSED);
  });

  test('unassessed detection: vacant land use with no building', () => {
    expect(arb.countyLooksUnassessed({ livingAreaSqft: null, yearBuilt: null, landUseDescription: 'Vacant Residential Platted' })).toBe(true);
    expect(arb.countyLooksUnassessed({ unassessedVacant: true })).toBe(true);
    expect(arb.countyLooksUnassessed({ livingAreaSqft: 2100, yearBuilt: 2005, landUseDescription: 'Single Family' })).toBe(false);
  });
});

// ── Engine input mapping ──────────────────────────────────────
describe('engine input mapping', () => {
  const facts = (homeSource, lotSource = SQFT_SOURCES.COUNTY_ASSESSED) => ({
    home: { value: 1600, source: homeSource, confidence: 'medium', rejected: [] },
    lot: { value: 8000, source: lotSource, confidence: 'high', rejected: [] },
    newConstruction: false,
    tenant: false,
  });

  test('commercial intent feeds footprint under both names and asserts measurement provenance', () => {
    const intent = { ...baseIntent(), is_commercial: true, category: 'COMMERCIAL', commercial_risk_type: 'restaurant_food', commercial_subtype: 'restaurant' };
    const input = buildEngineInput({ intent, propertyFacts: facts(SQFT_SOURCES.CALLER_STATED), context: {} });
    expect(input.footprintSqFt).toBe(1600);
    expect(input.homeSqFt).toBe(1600);
    expect(input.buildingSizeMeasured).toBe(true);
    expect(input.commercialRiskType).toBe('restaurant_food');
  });

  test('fallback-sourced building size must NOT auto-price commercial pest', () => {
    const intent = { ...baseIntent(), is_commercial: true, category: 'COMMERCIAL' };
    const input = buildEngineInput({ intent, propertyFacts: facts(SQFT_SOURCES.SUBDIVISION_MEDIAN), context: {} });
    expect(input.buildingSizeMeasured).toBe(false);
  });

  test('fallback-sourced lot does not assert lotSizeMeasured', () => {
    const input = buildEngineInput({
      intent: baseIntent(),
      propertyFacts: facts(SQFT_SOURCES.COUNTY_ASSESSED, SQFT_SOURCES.LOOKUP_ESTIMATE),
      context: {},
    });
    expect(input.lotSizeMeasured).toBe(false);
  });
});

// ── Totals ────────────────────────────────────────────────────
describe('totals derivation', () => {
  test('prefers the engine summary buckets', () => {
    const totals = deriveTotals({
      summary: { recurringMonthlyAfterDiscount: 39.5, recurringAnnualAfterDiscount: 474, oneTimeTotal: 99, specialtyTotal: 0 },
      lineItems: [],
    });
    expect(totals).toEqual({ monthly: 39.5, annual: 474, oneTime: 99 });
  });

  test('falls back to summing priced lines when the summary is empty (commercial flat lines)', () => {
    const totals = deriveTotals({
      summary: {},
      lineItems: [
        { service: 'commercial_pest', monthly: 105.02, annual: 1260.22 },
        { service: 'commercial_pest_manual', quoteRequired: true, monthly: null },
      ],
    });
    expect(totals.monthly).toBe(105.02);
    expect(totals.annual).toBe(1260.22);
  });
});

// ── Lane classification ───────────────────────────────────────
describe('lane classification', () => {
  const pricedResult = () => ({
    summary: {},
    lineItems: [{ service: 'pest_control', monthly: 39, annual: 468, pricingConfidence: 'high' }],
  });
  const solidFacts = () => ({
    home: { value: 2100, source: SQFT_SOURCES.COUNTY_ASSESSED, confidence: 'high', rejected: [] },
    lot: { value: 9000, source: SQFT_SOURCES.COUNTY_ASSESSED, confidence: 'high', rejected: [] },
    newConstruction: false,
    tenant: false,
  });
  const cleanArgs = () => ({
    intent: baseIntent(),
    propertyFacts: solidFacts(),
    engineResult: pricedResult(),
    totals: { monthly: 39, annual: 468, oneTime: 0 },
    comps: { samples: 10, median: 41, outlier: false, insufficient: false },
    calibration: [],
    context: {
      isExistingCustomer: false,
      extractionSource: 'enriched',
      transcript: 'Caller: hi, I am looking for quarterly pest control at my house.',
      smsThread: [],
    },
  });

  test('clean draft lands green', () => {
    const { lane, reasons } = classifyLane(cleanArgs());
    expect(lane).toBe(LANES.GREEN);
    expect(reasons).toEqual([]);
  });

  test('composer phone that diverges from the verified caller ID parks yellow with the number surfaced', () => {
    const args = cleanArgs();
    args.context.phone = '+19415550000';
    args.intent.customer_phone = '+19415551234';
    const { lane, reasons } = classifyLane(args);
    expect(lane).toBe(LANES.YELLOW);
    expect(reasons.some((r) => r.includes('different contact number') && r.includes('+19415551234'))).toBe(true);
  });

  test('same number in different formatting adds no divergence reason', () => {
    const args = cleanArgs();
    args.context.phone = '(941) 000-0000';
    const { lane, reasons } = classifyLane(args);
    expect(lane).toBe(LANES.GREEN);
    expect(reasons).toEqual([]);
  });

  test('composer skip is red', () => {
    const args = cleanArgs();
    args.intent = { ...baseIntent(), decision: 'skip', skip_reason: 'rodent trapping is manual-scope' };
    expect(classifyLane(args).lane).toBe(LANES.RED);
  });

  test('commercial over 10k sqft is red (relationship quote)', () => {
    const args = cleanArgs();
    args.intent = { ...baseIntent(), is_commercial: true, category: 'COMMERCIAL' };
    args.propertyFacts = { ...solidFacts(), home: { value: 14250, source: SQFT_SOURCES.COUNTY_ASSESSED, rejected: [] } };
    expect(classifyLane(args).lane).toBe(LANES.RED);
  });

  test('nothing auto-priceable is red', () => {
    const args = cleanArgs();
    args.engineResult = { summary: {}, lineItems: [{ service: 'commercial_pest', quoteRequired: true, manualReviewReasons: ['commercial_pest_missing_building_footprint'] }] };
    args.totals = { monthly: 0, annual: 0, oneTime: 0 };
    expect(classifyLane(args).lane).toBe(LANES.RED);
  });

  test('fallback sqft source forces yellow', () => {
    const args = cleanArgs();
    args.propertyFacts = { ...solidFacts(), home: { value: 1799, source: SQFT_SOURCES.SUBDIVISION_MEDIAN, sampleCount: 268, rejected: [] } };
    const { lane, reasons } = classifyLane(args);
    expect(lane).toBe(LANES.YELLOW);
    expect(reasons.join(' ')).toMatch(/subdivision_median/);
  });

  test('constraint flags force yellow', () => {
    const args = cleanArgs();
    args.intent = { ...baseIntent(), constraint_flags: [{ flag: 'interior_only', note: 'landlord covers exterior' }] };
    const { lane, reasons } = classifyLane(args);
    expect(lane).toBe(LANES.YELLOW);
    expect(reasons.join(' ')).toMatch(/interior_only/);
  });

  test('comps outlier forces yellow', () => {
    const args = cleanArgs();
    args.comps = { samples: 12, median: 100, outlier: true, insufficient: false };
    expect(classifyLane(args).lane).toBe(LANES.YELLOW);
  });

  test('partial manual-quote lines force yellow, not red', () => {
    const args = cleanArgs();
    args.engineResult = {
      summary: {},
      lineItems: [
        { service: 'pest_control', monthly: 39, annual: 468 },
        { service: 'rodent_bait', quoteRequired: true },
      ],
    };
    const { lane, reasons } = classifyLane(args);
    expect(lane).toBe(LANES.YELLOW);
    expect(reasons.join(' ')).toMatch(/rodent_bait/);
  });

  test('existing active customer forces yellow (upsell review)', () => {
    const args = cleanArgs();
    args.context = { isExistingCustomer: true, extractionSource: 'enriched' };
    expect(classifyLane(args).lane).toBe(LANES.YELLOW);
  });

  test('manual-review detection covers every engine flag shape', () => {
    expect(draftPriv.lineRequiresReview({ quoteRequired: true })).toBe(true);
    expect(draftPriv.lineRequiresReview({ requiresManualReview: true })).toBe(true);
    expect(draftPriv.lineRequiresReview({ manualReviewReasons: ['x'] })).toBe(true);
    expect(draftPriv.lineRequiresReview({ monthly: 10 })).toBe(false);
  });

  test('evidence not covering every service forces yellow', () => {
    const args = cleanArgs();
    args.intent = { ...baseIntent(), services: { pest: {}, lawn: {} }, evidence: [{ decision: 'pest', quote: 'q', speaker: 'caller' }] };
    const { lane, reasons } = classifyLane(args);
    expect(lane).toBe(LANES.YELLOW);
    expect(reasons.join(' ')).toMatch(/evidence/);
  });

  test('ambiguous shared-phone profile match forces yellow', () => {
    const args = cleanArgs();
    args.context = { isExistingCustomer: false, extractionSource: 'enriched', customerPhoneAmbiguous: true };
    const { lane, reasons } = classifyLane(args);
    expect(lane).toBe(LANES.YELLOW);
    expect(reasons.join(' ')).toMatch(/share this phone/);
  });
});

// ── Codex-review regressions (PR #2761) ──────────────────────
describe('review fixes', () => {
  const { _private: ctxPriv } = require('../services/estimator-engine/context-builder');
  const { _private: idxPriv } = require('../services/estimator-engine/index');

  test('installation totals count toward one-time money', () => {
    const totals = deriveTotals({
      summary: { recurringMonthlyAfterDiscount: 40, recurringAnnualAfterDiscount: 480, oneTimeTotal: 0, installationTotal: 350 },
      lineItems: [],
    });
    expect(totals.oneTime).toBe(350);
  });

  test('shared phone: name match beats recency; no match marks ambiguous', () => {
    const rows = [
      { id: 'newer', first_name: 'Pat', last_name: 'Landlord' },
      { id: 'older', first_name: 'Sam', last_name: 'Caller' },
    ];
    const matched = ctxPriv.pickCustomerMatch(rows, { caller: { first_name: 'Sam', last_name: 'Caller' } });
    expect(matched.customer.id).toBe('older');
    expect(matched.ambiguous).toBe(false);
    const unmatched = ctxPriv.pickCustomerMatch(rows, { caller: { first_name: 'Alex', last_name: 'Unknown' } });
    expect(unmatched.customer.id).toBe('newer');
    expect(unmatched.ambiguous).toBe(true);
  });

  test('shared phone: same first name with a DIFFERENT last name is ambiguous, not a match', () => {
    const rows = [
      { id: 'a', first_name: 'Sam', last_name: 'Landlord' },
      { id: 'b', first_name: 'Sam', last_name: 'Tenant' },
    ];
    const result = ctxPriv.pickCustomerMatch(rows, { caller: { first_name: 'Sam', last_name: 'Visitor' } });
    expect(result.ambiguous).toBe(true);
  });

  test('shared phone: MULTIPLE rows with the same full name (multi-property customer) stay ambiguous', () => {
    const rows = [
      { id: 'home-a', first_name: 'Sam', last_name: 'Caller' },
      { id: 'home-b', first_name: 'Sam', last_name: 'Caller' },
    ];
    const result = ctxPriv.pickCustomerMatch(rows, { caller: { first_name: 'Sam', last_name: 'Caller' } });
    expect(result.ambiguous).toBe(true);
    expect(result.customer.id).toBe('home-a');
  });

  test('property type resolves from lookup record, then extraction', () => {
    const fromRecord = resolvePropertyFacts({
      extraction: { property: { property_type: 'condo' } },
      propertyRecord: { propertyType: 'Townhome', squareFootage: 1400, yearBuilt: 2010, _parcel: countyParcel() },
      customer: null,
      isCommercial: false,
      subdivisionMedian: null,
    });
    expect(fromRecord.propertyType).toBe('townhome_end');
    const fromExtraction = resolvePropertyFacts({
      extraction: { property: { property_type: 'condo' } },
      propertyRecord: null,
      customer: null,
      isCommercial: false,
      subdivisionMedian: null,
    });
    expect(fromExtraction.propertyType).toBe('condo_ground');
  });

  test('engine input carries the resolved property type, stories, and prior services', () => {
    const input = buildEngineInput({
      intent: baseIntent(),
      propertyFacts: {
        home: { value: 1400, source: SQFT_SOURCES.COUNTY_ASSESSED, rejected: [] },
        lot: { value: 5000, source: SQFT_SOURCES.COUNTY_ASSESSED, rejected: [] },
        propertyType: 'Condo',
        stories: 2,
      },
      context: {},
      priorQualifyingServices: ['lawn_care'],
    });
    expect(input.propertyType).toBe('Condo');
    expect(input.stories).toBe(2);
    expect(input.priorQualifyingServices).toEqual(['lawn_care']);
  });

  test('fresh resolved property type beats the profile saved type', () => {
    const input = buildEngineInput({
      intent: baseIntent(),
      propertyFacts: {
        home: { value: 1400, source: SQFT_SOURCES.COUNTY_ASSESSED, rejected: [] },
        lot: { value: 5000, source: SQFT_SOURCES.COUNTY_ASSESSED, rejected: [] },
        propertyType: 'Townhome',
      },
      context: { customer: { property_type: 'Single Family' } },
    });
    expect(input.propertyType).toBe('Townhome');
  });

  test('street-address comparison detects a different quoted property', () => {
    expect(idxPriv.sameStreetAddress('123 Example St, Testville FL', '123 Example Street')).toBe(true);
    expect(idxPriv.sameStreetAddress('123 Example St', '456 Other Rd')).toBe(false);
    expect(idxPriv.sameStreetAddress('123 Example St', null)).toBe(false);
  });

  test('street comparison catches suffix and directional corrections', () => {
    expect(idxPriv.sameStreetAddress('123 Palm St', '123 Palm Ave')).toBe(false);
    expect(idxPriv.sameStreetAddress('123 N Palm Ave', '123 North Palm Avenue')).toBe(true);
  });

  test('street comparison preserves explicit apartment identities', () => {
    expect(idxPriv.sameStreetAddress(
      '123 Palm Ave, Apt A, Bradenton, FL 34209',
      '123 Palm Avenue Apt A, Bradenton FL 34209',
    )).toBe(true);
    expect(idxPriv.sameStreetAddress(
      '123 Palm Ave Apt A, Bradenton FL 34209',
      '123 Palm Ave Apt B, Bradenton FL 34209',
    )).toBe(false);
    // A missing unit is not proof of a different property, so duplicate
    // detection stays conservative when only one side carries it.
    expect(idxPriv.sameStreetAddress(
      '123 Palm Ave, Bradenton FL 34209',
      '123 Palm Ave Apt A, Bradenton FL 34209',
    )).toBe(true);
    expect(idxPriv.sameStreetAddress(
      '123 Palm Ave, Bradenton FL 34209',
      '123 Palm Ave Apt A, Bradenton FL 34209',
      { requireExactUnit: true },
    )).toBe(false);
    expect(idxPriv.sameStreetAddress(
      '123 Palm Ave Apt A, Bradenton FL 34209',
      '123 Palm Ave Apt A, Bradenton FL 34209',
      { requireExactUnit: true },
    )).toBe(true);
  });

  test('composer adding locality to a bare street triggers a re-gather', () => {
    expect(idxPriv.addressAddsLocality('123 Palm Ave, Bradenton FL 34209', '123 Palm Ave')).toBe(true);
    expect(idxPriv.addressAddsLocality('123 Palm Ave', '123 Palm Ave, Bradenton FL')).toBe(false);
    expect(idxPriv.addressAddsLocality('123 Palm Ave, Bradenton', '123 Palm Ave, Sarasota')).toBe(false);
  });

  test('an all-provisional draft is yellow, not red-suppressed', () => {
    const { lane, reasons } = classifyLane({
      intent: { ...baseIntent(), services: { lawn: { track: 'st_augustine', tier: 'enhanced' } } },
      propertyFacts: {
        home: { value: 2100, source: SQFT_SOURCES.COUNTY_ASSESSED, rejected: [] },
        lot: { value: 45000, source: SQFT_SOURCES.COUNTY_ASSESSED, rejected: [] },
      },
      engineResult: {
        summary: {},
        lineItems: [{ service: 'lawn_care', monthly: 260, annual: 3120, customQuoteFlag: true }],
      },
      totals: { monthly: 260, annual: 3120, oneTime: 0 },
      comps: null,
      calibration: [],
      context: { isExistingCustomer: false, extractionSource: 'enriched', transcript: 'looking for quarterly pest control', smsThread: [] },
    });
    expect(lane).toBe(LANES.YELLOW);
    expect(reasons.join(' ')).toMatch(/PROVISIONAL/);
  });

  test('verified sqft overrides count as authoritative, listing evidence does not', () => {
    const verified = resolvePropertyFacts({
      extraction: { property: {} },
      propertyRecord: {
        squareFootage: 2450,
        yearBuilt: 2012,
        _fieldEvidence: { squareFootage: { sourceType: 'verified' } },
        _parcel: countyParcel(),
      },
      customer: null,
      isCommercial: false,
      subdivisionMedian: null,
    });
    expect(verified.home.value).toBe(2450);
    expect(verified.home.source).toBe(SQFT_SOURCES.COUNTY_ASSESSED);
  });

  test('street comparison treats a city or ZIP change as a different parcel', () => {
    expect(idxPriv.sameStreetAddress('123 Palm Ave, Bradenton FL', '123 Palm Avenue, Sarasota FL')).toBe(false);
    expect(idxPriv.sameStreetAddress('123 Palm Ave, Bradenton FL 34209', '123 Palm Ave, Bradenton FL 34211')).toBe(false);
    expect(idxPriv.sameStreetAddress('123 Palm Ave, Bradenton FL 34209', '123 Palm Avenue, Bradenton FL 34209')).toBe(true);
    expect(idxPriv.sameStreetAddress('123 Palm Ave, Bradenton', '123 Palm Ave')).toBe(true);
  });

  test('token-sharing city pairs are still different parcels (North Port vs Port Charlotte)', () => {
    expect(idxPriv.sameStreetAddress('123 Palm Ave, North Port FL', '123 Palm Ave, Port Charlotte FL')).toBe(false);
  });

  test('priced-but-custom-quote lines are review-blocking', () => {
    expect(draftPriv.lineRequiresReview({ monthly: 250, customQuoteFlag: true })).toBe(true);
    expect(draftPriv.lineRequiresReview({ monthly: 250, requiresCustomQuote: true })).toBe(true);
  });

  test('stored totals stay CONSISTENT with the engine payload when priced review lines exist', () => {
    // Money-consistency rule (pre-push P0): the public view recomputes from
    // the engine payload, so stored totals must match it — priced review
    // lines stay in the totals and the lane flags them as provisional.
    const totals = deriveTotals({
      summary: { recurringMonthlyAfterDiscount: 300, recurringAnnualAfterDiscount: 3600, oneTimeTotal: 0 },
      lineItems: [
        { service: 'pest_control', monthly: 40, annual: 480 },
        { service: 'lawn_care', monthly: 260, annual: 3120, customQuoteFlag: true },
      ],
    });
    expect(totals.monthly).toBe(300);
    expect(totals.annual).toBe(3600);
  });

  test('priced custom-quote lines flag totals as provisional in the lane reasons', () => {
    const { lane, reasons } = classifyLane({
      intent: baseIntent(),
      propertyFacts: {
        home: { value: 2100, source: SQFT_SOURCES.COUNTY_ASSESSED, rejected: [] },
        lot: { value: 9000, source: SQFT_SOURCES.COUNTY_ASSESSED, rejected: [] },
      },
      engineResult: {
        summary: {},
        lineItems: [
          { service: 'pest_control', monthly: 40, annual: 480 },
          { service: 'lawn_care', monthly: 260, annual: 3120, customQuoteFlag: true },
        ],
      },
      totals: { monthly: 300, annual: 3600, oneTime: 0 },
      comps: null,
      calibration: [],
      context: { isExistingCustomer: false, extractionSource: 'enriched', transcript: 'looking for quarterly pest control', smsThread: [] },
    });
    expect(lane).toBe(LANES.YELLOW);
    expect(reasons.join(' ')).toMatch(/PROVISIONAL/);
  });

  test('fabricated evidence quotes force yellow; verbatim quotes pass', () => {
    const context = { transcript: 'Caller: I want quarterly pest control please.', smsThread: [] };
    const fabricated = draftPriv.verifyEvidenceQuotes(
      { evidence: [{ decision: 'pest', quote: 'definitely sign me up for the platinum plan' }] },
      context,
    );
    expect(fabricated.unverified).toBe(1);
    const verbatim = draftPriv.verifyEvidenceQuotes(
      { evidence: [{ decision: 'pest', quote: 'I want quarterly pest control' }] },
      context,
    );
    expect(verbatim.unverified).toBe(0);
  });

  test('commercial pest without a risk type forces yellow', () => {
    const { lane, reasons } = classifyLane({
      intent: {
        ...baseIntent(),
        is_commercial: true,
        category: 'COMMERCIAL',
        commercial_risk_type: null,
        evidence: [{ decision: 'pest', quote: 'looking for quarterly pest control', speaker: 'caller' }],
      },
      propertyFacts: {
        home: { value: 1600, source: SQFT_SOURCES.CALLER_STATED, rejected: [] },
        lot: { value: 8000, source: SQFT_SOURCES.COUNTY_ASSESSED, rejected: [] },
      },
      engineResult: { summary: {}, lineItems: [{ service: 'commercial_pest', monthly: 105, annual: 1260 }] },
      totals: { monthly: 105, annual: 1260, oneTime: 0 },
      comps: null,
      calibration: [],
      context: { isExistingCustomer: false, extractionSource: 'enriched', transcript: 'looking for quarterly pest control', smsThread: [] },
    });
    expect(lane).toBe(LANES.YELLOW);
    expect(reasons.join(' ')).toMatch(/risk type/);
  });

  test('non-county sqft evidence never claims county-assessed confidence', () => {
    const record = {
      squareFootage: 2600,
      yearBuilt: 2015,
      _fieldEvidence: { squareFootage: { sourceType: 'listing' } },
      _parcel: countyParcel(),
    };
    const facts = resolvePropertyFacts({
      extraction: { property: {} },
      propertyRecord: record,
      customer: null,
      isCommercial: false,
      subdivisionMedian: null,
    });
    expect(facts.home.source).toBe(SQFT_SOURCES.LOOKUP_ESTIMATE);
  });

  test('treated-lawn profile sqft is never a home-sqft source', () => {
    const facts = resolvePropertyFacts({
      extraction: { property: {} },
      propertyRecord: null,
      customer: { property_sqft: 6000, lot_sqft: 9000 },
      isCommercial: false,
      subdivisionMedian: null,
    });
    expect(facts.home.value).toBeNull();
    expect(facts.home.source).toBe(SQFT_SOURCES.NONE);
  });

  test('profile lawn sqft feeds measured turf ONLY when the profile describes the quoted property', () => {
    const facts = {
      home: { value: 2100, source: SQFT_SOURCES.COUNTY_ASSESSED, rejected: [] },
      lot: { value: 9000, source: SQFT_SOURCES.COUNTY_ASSESSED, rejected: [] },
    };
    const matched = buildEngineInput({
      intent: baseIntent(),
      propertyFacts: facts,
      context: { customer: { property_sqft: 6000 } },
      profileDescribesQuotedProperty: true,
    });
    expect(matched.measuredTurfSf).toBe(6000);
    expect(matched.homeSqFt).toBe(2100);
    // Different quoted property (extraction-supplied address, re-gather, or
    // ambiguous match) → the saved home's turf/type never leak in.
    const differentProperty = buildEngineInput({
      intent: baseIntent(),
      propertyFacts: facts,
      context: { customer: { property_sqft: 6000, property_type: 'Condo' } },
      profileDescribesQuotedProperty: false,
    });
    expect(differentProperty.measuredTurfSf).toBeUndefined();
    expect(differentProperty.propertyType).toBe('Single Family');
  });

  test('pricing-safe property type keys reach the pest normalizer alias table', () => {
    expect(arb.pricingSafePropertyType('Condo')).toBe('condo_ground');
    expect(arb.pricingSafePropertyType('condo')).toBe('condo_ground');
    expect(arb.pricingSafePropertyType('Townhome')).toBe('townhome_end');
    expect(arb.pricingSafePropertyType('Interior Townhome')).toBe('townhome_interior');
    expect(arb.pricingSafePropertyType('townhouse')).toBe('townhome_end');
    expect(arb.pricingSafePropertyType('single_family')).toBe('single_family');
    expect(arb.pricingSafePropertyType('Single Family')).toBe('single_family');
    expect(arb.pricingSafePropertyType(null)).toBeNull();
  });

  test('fallback lot source forces yellow for lot-driven services', () => {
    const { lane, reasons } = classifyLane({
      intent: { ...baseIntent(), services: { lawn: { track: 'st_augustine', tier: 'enhanced' } } },
      propertyFacts: {
        home: { value: 2100, source: SQFT_SOURCES.COUNTY_ASSESSED, rejected: [] },
        lot: { value: 8000, source: SQFT_SOURCES.LOOKUP_ESTIMATE, rejected: [] },
        newConstruction: false,
        tenant: false,
      },
      engineResult: { summary: {}, lineItems: [{ service: 'lawn_care', monthly: 60, annual: 720, turfSf: 5200 }] },
      totals: { monthly: 60, annual: 720, oneTime: 0 },
      comps: { samples: 10, median: 62, outlier: false, insufficient: false },
      calibration: [],
      context: { isExistingCustomer: false, extractionSource: 'enriched' },
    });
    expect(lane).toBe(LANES.YELLOW);
    expect(reasons.join(' ')).toMatch(/lot sqft from fallback/);
  });

  test('unitLineOverride composes the texted unit into the service address without doubling one already there', () => {
    const base = {
      extraction: { property: { service_address: { street_line_1: '1048 Example Lakes Cir', city: 'Sarasota', postal_code: '34232' } } },
      unitLineOverride: 'Apt 204',
    };
    expect(idxPriv.addressFromContext(base)).toBe('1048 Example Lakes Cir Apt 204, Sarasota, FL 34232');
    // The SAME unit already inline: untouched. A different one: replaced (the customer's answer wins).
    const sameUnit = { ...base, extraction: { property: { service_address: { street_line_1: '1048 Example Lakes Cir Unit 204', city: 'Sarasota', postal_code: '34232' } } } };
    expect(idxPriv.addressFromContext(sameUnit)).toBe('1048 Example Lakes Cir Unit 204, Sarasota, FL 34232');
    const withUnit = { ...base, extraction: { property: { service_address: { street_line_1: '1048 Example Lakes Cir Apt 9', city: 'Sarasota', postal_code: '34232' } } } };
    expect(idxPriv.addressFromContext(withUnit)).toBe('1048 Example Lakes Cir Apt 204, Sarasota, FL 34232');
    const leadOnly = { extraction: null, lead: { address: '5 Other Rd', city: 'Venice', zip: '34285' }, leadIsForThisCall: true, unitLineOverride: 'Apt 204' };
    expect(idxPriv.addressFromContext(leadOnly)).toBe('5 Other Rd Apt 204, Venice, 34285');
    expect(idxPriv.addressFromContext({ ...leadOnly, unitLineOverride: null })).toBe('5 Other Rd, Venice, 34285');
    // A lead line the write-back already formatted carries the unit as its
    // own comma segment — never doubled.
    const commaForm = { extraction: null, lead: { address: '5 Other Rd, Apt 204, Venice, FL 34285' }, leadIsForThisCall: true, unitLineOverride: 'Apt 204' };
    expect(idxPriv.addressFromContext(commaForm)).toBe('5 Other Rd, Apt 204, Venice, FL 34285');
    // A DIFFERENT unit on the line is the stale/misheard one — replaced by the answer, never kept beside it.
    const staleInline = { extraction: null, lead: { address: '5 Other Rd Apt 9, Venice, FL 34285' }, leadIsForThisCall: true, unitLineOverride: 'Apt 204' };
    expect(idxPriv.addressFromContext(staleInline)).toBe('5 Other Rd Apt 204, Venice, FL 34285');
    const staleComma = { extraction: null, lead: { address: '5 Other Rd, Apt 9, Venice, FL 34285' }, leadIsForThisCall: true, unitLineOverride: 'Unit 204' };
    expect(idxPriv.addressFromContext(staleComma)).toBe('5 Other Rd Unit 204, Venice, FL 34285');
    // The UNIT-FIRST form is kept, never doubled: same unit untouched, a different one replaced in place.
    const unitFirstSame = { extraction: null, lead: { address: 'Unit 204, 5 Other Rd, Venice, FL 34285' }, leadIsForThisCall: true, unitLineOverride: 'Apt 204' };
    expect(idxPriv.addressFromContext(unitFirstSame)).toBe('Unit 204, 5 Other Rd, Venice, FL 34285');
    const unitFirstStale = { extraction: null, lead: { address: 'Apt 9, 5 Other Rd, Venice, FL 34285' }, leadIsForThisCall: true, unitLineOverride: 'Apt 204' };
    expect(idxPriv.addressFromContext(unitFirstStale)).toBe('Apt 204, 5 Other Rd, Venice, FL 34285');
    expect(idxPriv.addressFromContext({ ...unitFirstStale, lead: { address: '#9, 5 Other Rd, Venice, FL 34285' } })).toBe('Apt 204, 5 Other Rd, Venice, FL 34285');
    // The shared helper reads the unit in either position.
    const { unitAnywhereOnLine, splitUnitFirstLine, dwellingUnitOnLine, structuralUnitPart } = require('../utils/address-normalizer');
    expect(unitAnywhereOnLine('Apt 204, 5 Other Rd, Venice, FL 34285')).toBe('Apt 204');
    expect(unitAnywhereOnLine('5 Other Rd Apt 204, Venice, FL 34285')).toBe('Apt 204');
    expect(unitAnywhereOnLine('5 Other Rd, Venice, FL 34285')).toBe('');
    expect(splitUnitFirstLine('4501 Space Coast Blvd, Venice, FL')).toBeNull();
    expect(splitUnitFirstLine('Apt 204')).toBeNull();
    // Multi-part and structural leading units are the same vocabulary as the trailing peel (codex r6 P1).
    expect(splitUnitFirstLine('Bldg 9 Apt 204, 123 Main St, Sarasota, FL 34232')).toEqual({ unit: 'Bldg 9 Apt 204', rest: '123 Main St, Sarasota, FL 34232' });
    expect(unitAnywhereOnLine('Bldg 9 Apt 204, 123 Main St, Sarasota, FL 34232')).toBe('Bldg 9 Apt 204');
    expect(unitAnywhereOnLine('Floor 2, 123 Main St')).toBe('Floor 2');
    // A STRUCTURAL component is preserved beside the answered dwelling unit (pre-push codex P1 on #3804).
    const multiStale = { extraction: null, lead: { address: 'Bldg 9 Apt 9, 5 Other Rd, Venice, FL 34285' }, leadIsForThisCall: true, unitLineOverride: 'Apt 204' };
    expect(idxPriv.addressFromContext(multiStale)).toBe('Bldg 9 Apt 204, 5 Other Rd, Venice, FL 34285');
    const structuralOnly = { extraction: null, lead: { address: 'Bldg 9, 5 Other Rd, Venice, FL 34285' }, leadIsForThisCall: true, unitLineOverride: 'Apt 204' };
    expect(idxPriv.addressFromContext(structuralOnly)).toBe('Bldg 9 Apt 204, 5 Other Rd, Venice, FL 34285');
    const structuralTrailing = { extraction: null, lead: { address: '5 Other Rd Bldg 9, Venice, FL 34285' }, leadIsForThisCall: true, unitLineOverride: 'Apt 204' };
    expect(idxPriv.addressFromContext(structuralTrailing)).toBe('5 Other Rd Bldg 9 Apt 204, Venice, FL 34285');
    expect(dwellingUnitOnLine('Bldg 9, 5 Other Rd')).toBe('');
    expect(dwellingUnitOnLine('Bldg 9 Apt 204, 5 Other Rd')).toBe('Apt 204');
    expect(dwellingUnitOnLine('5 Other Rd #204')).toBe('Unit 204');
    expect(structuralUnitPart('Bldg 9 Apt 9')).toBe('Bldg 9');
    expect(structuralUnitPart('Apt 9')).toBe('');
    // The comma-free unit-first forms the canonical matcher supports (codex r1 P2 on #3804).
    expect(splitUnitFirstLine('Apt 204 at 123 Main St, Sarasota, FL 34232')).toEqual({ unit: 'Apt 204', rest: '123 Main St, Sarasota, FL 34232' });
    expect(splitUnitFirstLine('Unit 204 123 Main St')).toEqual({ unit: 'Unit 204', rest: '123 Main St' });
    expect(splitUnitFirstLine('#204 900 Bayview Ter, Venice')).toEqual({ unit: 'Unit 204', rest: '900 Bayview Ter, Venice' });
    expect(splitUnitFirstLine('123 Main St Apt 204')).toBeNull();
    // Longer designator spellings win over their prefixes in the comma-free form (codex r2 P2 on #3804).
    expect(splitUnitFirstLine('Floor 2 123 Main St, Sarasota')).toEqual({ unit: 'Floor 2', rest: '123 Main St, Sarasota' });
    expect(splitUnitFirstLine('Building 9 Apt 204 123 Main St')).toEqual({ unit: 'Building 9 Apt 204', rest: '123 Main St' });
    // Every consecutive leading unit segment folds into one unit (codex r3 P2 on #3804).
    expect(splitUnitFirstLine('Bldg 9, Apt 204, 123 Main St, Sarasota')).toEqual({ unit: 'Bldg 9 Apt 204', rest: '123 Main St, Sarasota' });
    expect(dwellingUnitOnLine('Bldg 9, Apt 204, 123 Main St')).toBe('Apt 204');
    const segmentedSame = { extraction: null, lead: { address: 'Bldg 9, Apt 204, 5 Other Rd, Venice, FL 34285' }, leadIsForThisCall: true, unitLineOverride: 'Apt 204' };
    expect(idxPriv.addressFromContext(segmentedSame)).toBe('Bldg 9, Apt 204, 5 Other Rd, Venice, FL 34285');
    const segmentedStale = { extraction: null, lead: { address: 'Bldg 9, Apt 9, 5 Other Rd, Venice, FL 34285' }, leadIsForThisCall: true, unitLineOverride: 'Apt 204' };
    expect(idxPriv.addressFromContext(segmentedStale)).toBe('Bldg 9 Apt 204, 5 Other Rd, Venice, FL 34285');
    const inlineSame = { extraction: null, lead: { address: 'Apt 204 at 123 Main St, Sarasota, FL 34232' }, leadIsForThisCall: true, unitLineOverride: 'Apt 204' };
    expect(idxPriv.addressFromContext(inlineSame)).toBe('Apt 204 at 123 Main St, Sarasota, FL 34232');
    const inlineStale = { extraction: null, lead: { address: 'Unit 9 123 Main St, Sarasota, FL 34232' }, leadIsForThisCall: true, unitLineOverride: 'Apt 204' };
    expect(idxPriv.addressFromContext(inlineStale)).toBe('Apt 204, 123 Main St, Sarasota, FL 34232');
  });

  test('serviceAddressOverride (the item-bound building) outranks the extraction AND the lead/customer lines of an extraction-less fallback context', () => {
    const building = { street_line_1: '1048 Example Lakes Cir', city: 'Sarasota', postal_code: '34232' };
    const noExtraction = { extraction: null, lead: { address: '5 Other Rd, Venice, FL 34285' }, leadIsForThisCall: true, serviceAddressOverride: building, unitLineOverride: 'Apt 204' };
    expect(idxPriv.addressFromContext(noExtraction)).toBe('1048 Example Lakes Cir Apt 204, Sarasota, FL 34232');
    const otherExtraction = { extraction: { property: { service_address: { street_line_1: '9 Elsewhere Ave', city: 'Venice', postal_code: '34285' } } }, serviceAddressOverride: building };
    expect(idxPriv.addressFromContext(otherExtraction)).toBe('1048 Example Lakes Cir, Sarasota, FL 34232');
    // A street-only building: no "…, FL" stub (pre-push codex P1, r9) — the
    // bare street, or the locality of a record naming the SAME street.
    expect(idxPriv.addressFromContext({ extraction: null, lead: null, serviceAddressOverride: { street_line_1: '1048 Example Lakes Cir' } })).toBe('1048 Example Lakes Cir');
    const streetOnly = { street_line_1: '1048 Example Lakes Cir' };
    expect(idxPriv.addressFromContext({ extraction: { property: { service_address: { street_line_1: '1048 Example Lakes Circle', city: 'Sarasota', postal_code: '34232' } } }, serviceAddressOverride: streetOnly }))
      .toBe('1048 Example Lakes Cir, Sarasota, FL 34232');
    expect(idxPriv.addressFromContext({ extraction: null, lead: { address: '1048 Example Lakes Cir, Sarasota, FL 34232', city: 'Sarasota', zip: '34232' }, leadIsForThisCall: true, serviceAddressOverride: streetOnly }))
      .toBe('1048 Example Lakes Cir, Sarasota, FL 34232');
    // A record for ANOTHER street lends nothing — its locality could be another parcel's.
    expect(idxPriv.addressFromContext({ extraction: { property: { service_address: { street_line_1: '9 Elsewhere Ave', city: 'Venice', postal_code: '34285' } } }, lead: { address: '5 Other Rd', city: 'Venice', zip: '34285' }, leadIsForThisCall: true, serviceAddressOverride: streetOnly }))
      .toBe('1048 Example Lakes Cir');
    // An ambiguous shared-phone profile never lends locality either.
    expect(idxPriv.addressFromContext({ extraction: null, lead: null, customer: { address_line1: '1048 Example Lakes Cir', city: 'Sarasota', zip: '34232' }, customerPhoneAmbiguous: true, serviceAddressOverride: streetOnly }))
      .toBe('1048 Example Lakes Cir');
  });

  test('the unit-adoption compare judges the street the run HEARD, not a locality-borrowed composition (codex r9 P1 on #3804)', () => {
    // Street-only extraction + this call's lead on another property: the
    // composed line borrows Venice/34285, but the adoption compare must
    // still see the asked street.
    const ctx = { extraction: { property: { service_address: { street_line_1: '1048 Example Lakes Cir' } } }, lead: { address: '5 Other Rd', city: 'Venice', zip: '34285' }, leadIsForThisCall: true };
    expect(idxPriv.addressFromContext(ctx)).toBe('1048 Example Lakes Cir, Venice, FL 34285');
    expect(idxPriv.ownStreetForUnitAdoption(ctx)).toBe('1048 Example Lakes Cir');
    expect(idxPriv.sameStreetAddress(idxPriv.ownStreetForUnitAdoption(ctx), '1048 Example Lakes Cir, Sarasota, FL 34232')).toBe(true);
    // No extraction: the composed line (lead / customer records carry their own locality).
    expect(idxPriv.ownStreetForUnitAdoption({ extraction: null, lead: { address: '5 Other Rd, Venice, FL 34285' }, leadIsForThisCall: true })).toBe('5 Other Rd, Venice, FL 34285');
    expect(idxPriv.ownStreetForUnitAdoption({ extraction: null, lead: null })).toBe('');
  });

  test('the unit-adoption compare keeps the extraction\'s OWN locality — the same numbered street heard in ANOTHER city never adopts the fence (codex r14 P1 on #3804)', () => {
    const heard = { extraction: { property: { service_address: { street_line_1: '1048 Example Lakes Cir', city: 'Venice', postal_code: '34285' } } }, lead: null };
    expect(idxPriv.ownStreetForUnitAdoption(heard)).toBe('1048 Example Lakes Cir, Venice, FL 34285');
    expect(idxPriv.sameStreetAddress(idxPriv.ownStreetForUnitAdoption(heard), '1048 Example Lakes Cir, Sarasota, FL 34232')).toBe(false);
    // The same street in the SAME city still matches; a ZIP alone rides along too.
    expect(idxPriv.sameStreetAddress(idxPriv.ownStreetForUnitAdoption(heard), '1048 Example Lakes Cir, Venice, FL 34285')).toBe(true);
    expect(idxPriv.ownStreetForUnitAdoption({ extraction: { property: { service_address: { street_line_1: '1048 Example Lakes Cir', postal_code: '34232' } } } })).toBe('1048 Example Lakes Cir, FL 34232');
  });

  test('existing-customer address beats a stale phone-matched lead', () => {
    const context = {
      extraction: null,
      isExistingCustomer: true,
      customer: { address_line1: '10 Current Home Rd', city: 'Testville', state: 'FL', zip: '34200' },
      lead: { address: '99 Old Lead Property Ln', city: 'Elsewhere', zip: '34999' },
    };
    expect(idxPriv.addressFromContext(context)).toMatch(/Current Home/);
    context.isExistingCustomer = false;
    expect(idxPriv.addressFromContext(context)).toMatch(/Old Lead Property/);
  });

  test('ambiguous phone match never supplies the service address', () => {
    const context = {
      extraction: null,
      isExistingCustomer: false,
      customerPhoneAmbiguous: true,
      customer: { address_line1: '10 Wrong Profile Rd', city: 'Testville', state: 'FL', zip: '34200' },
      lead: null,
    };
    expect(idxPriv.addressFromContext(context)).toBeNull();
  });

  test('city comparison survives a formatting-dependent state/ZIP tail', () => {
    // Missing last comma folds "FL 34205" into the parsed city — the same
    // unit must still compare equal across formats.
    expect(idxPriv.sameStreetAddress(
      '123 Main St, Apt A, Bradenton, FL 34205',
      '123 Main St, Apt A, Bradenton FL 34205',
    )).toBe(true);
    // Genuinely different cities still differ.
    expect(idxPriv.sameStreetAddress(
      '123 Main St, Bradenton FL',
      '123 Main St, Sarasota FL',
    )).toBe(false);
  });

  test('duplicate guard clears against EVERY open estimate, not just the newest', () => {
    const open = [
      { id: 2, address: '456 Other Property Rd', created_at: '2026-07-16' }, // newest, different property
      { id: 1, address: '123 Example St', created_at: '2026-07-01' }, // older, SAME property
    ];
    const hit = draftPriv.conflictingOpenEstimate(open, '123 Example St, Testville, FL 34200');
    expect(hit?.id).toBe(1);
  });

  test('duplicate guard bypasses only when all open estimates street-differ', () => {
    const open = [
      { id: 2, address: '456 Other Property Rd' },
      { id: 1, address: '789 Third Property Ln' },
    ];
    expect(draftPriv.conflictingOpenEstimate(open, '123 Example St')).toBeNull();
    // An address-less open row can't be proven different — conservative block.
    expect(draftPriv.conflictingOpenEstimate([...open, { id: 3, address: null }], '123 Example St')?.id).toBe(3);
    // No drafted address at all — the newest open estimate blocks as before.
    expect(draftPriv.conflictingOpenEstimate(open, null)?.id).toBe(2);
    expect(draftPriv.conflictingOpenEstimate([], '123 Example St')).toBeNull();
  });

  test('comps filter uses the canonical service alias, not the composed label', () => {
    expect(draftPriv.compsSearchTerm(['pest'], 'Quarterly Pest Control')).toBe('pest');
    expect(draftPriv.compsSearchTerm(['bedBug'], 'Bed Bug Heat Treatment (3 rooms)')).toBe('bed bug');
    // Bundles never reach the filter, but the label fallback must survive.
    expect(draftPriv.compsSearchTerm([], 'Quarterly Pest Control + Lawn')).toBe('Quarterly Pest Control');
  });

  test('every composable service key has a comps alias', () => {
    const { ALLOWED_SERVICE_KEYS } = require('../services/estimator-engine/intent-schema');
    for (const key of ALLOWED_SERVICE_KEYS) {
      expect(draftPriv.SERVICE_COMPS_ALIASES[key]).toBeTruthy();
    }
  });

  test('bedBug HEAT is not composable — the pricer requires an equipment decision the call cannot supply', () => {
    const heat = {
      ...baseIntent(),
      services: { bedBug: { method: 'HEAT', rooms: 3, severity: 'moderate', prepStatus: 'ready', occupancyType: 'singleFamily' } },
      service_interest_label: 'Bed Bug Heat Treatment',
    };
    expect(validateIntent(heat).valid).toBe(false);
    const chemical = { ...heat, services: { bedBug: { ...heat.services.bedBug, method: 'CHEMICAL' } } };
    expect(validateIntent(chemical).valid).toBe(true);
  });

  test('specialty services require the facts their pricers require', () => {
    // bedBug: priceBedBugTreatment throws without rooms/severity/prep/occupancy —
    // a method-only intent must fail validation, not red-lane at pricing.
    const partialBedBug = { ...baseIntent(), services: { bedBug: { method: 'CHEMICAL' } }, service_interest_label: 'Bed Bug Treatment' };
    expect(validateIntent(partialBedBug).valid).toBe(false);
    // stinging: the pricer silently DEFAULTS missing species/tier/removal —
    // an incomplete intent must not green-lane a guessed price.
    const partialStinging = { ...baseIntent(), services: { stinging: { species: 'PAPER_WASP' } }, service_interest_label: 'Wasp Treatment' };
    expect(validateIntent(partialStinging).valid).toBe(false);
    const fullStinging = { ...baseIntent(), services: { stinging: { species: 'PAPER_WASP', tier: 2, removal: 'SMALL' } }, service_interest_label: 'Wasp Treatment' };
    expect(validateIntent(fullStinging).valid).toBe(true);
    // germanRoach: priceGermanRoach silently DEFAULTS a missing/invalid
    // severity to the light (cheapest) tier — a severity-less intent must
    // fail validation, not green-lane a guessed underquote.
    const partialGermanRoach = { ...baseIntent(), services: { germanRoach: {} }, service_interest_label: 'German Roach Cleanout' };
    expect(validateIntent(partialGermanRoach).valid).toBe(false);
    // 'severe' is a pricer-side alias, not a canonical tier — out of vocab.
    const aliasSeverity = { ...baseIntent(), services: { germanRoach: { severity: 'severe' } }, service_interest_label: 'German Roach Cleanout' };
    expect(validateIntent(aliasSeverity).valid).toBe(false);
    const fullGermanRoach = { ...baseIntent(), services: { germanRoach: { severity: 'light' } }, service_interest_label: 'German Roach Cleanout' };
    expect(validateIntent(fullGermanRoach).valid).toBe(true);
    // flea: normalizeFleaComplexity silently defaults to 'light' (cheapest)
    // — a complexity-less intent must fail validation, not green-lane a
    // guessed underquote.
    const partialFlea = { ...baseIntent(), services: { flea: {} }, service_interest_label: 'Flea Treatment' };
    expect(validateIntent(partialFlea).valid).toBe(false);
    const fullFlea = {
      ...baseIntent(),
      services: { flea: { fleaComplexity: 'moderate', fleaExterior: true, offerKey: 'flea_elimination_two_visit' } },
      service_interest_label: 'Flea Elimination',
    };
    expect(validateIntent(fullFlea).valid).toBe(true);
    // mosquito: an unset tier silently priced the pricer's default program —
    // seasonal-vs-monthly is the product choice, required.
    const partialMosquito = { ...baseIntent(), services: { mosquito: {} }, service_interest_label: 'Mosquito Program' };
    expect(validateIntent(partialMosquito).valid).toBe(false);
    const fullMosquito = { ...baseIntent(), services: { mosquito: { tier: 'seasonal9' } }, service_interest_label: 'Mosquito Program' };
    expect(validateIntent(fullMosquito).valid).toBe(true);
    // palm: pricePalmInjection THROWS without a count; only the fixed-rate
    // nutrition treatment is composable (size/diagnosis treatments skip).
    const partialPalm = { ...baseIntent(), services: { palm: { treatmentType: 'nutrition' } }, service_interest_label: 'Palm Injection' };
    expect(validateIntent(partialPalm).valid).toBe(false);
    const sizeTieredPalm = { ...baseIntent(), services: { palm: { treatmentType: 'insecticide', palmCount: 6 } }, service_interest_label: 'Palm Injection' };
    expect(validateIntent(sizeTieredPalm).valid).toBe(false);
    const fullPalm = { ...baseIntent(), services: { palm: { treatmentType: 'nutrition', palmCount: 6 } }, service_interest_label: 'Palm Injection' };
    expect(validateIntent(fullPalm).valid).toBe(true);
  });

  test('recurring lawn intent rejects the retired basic/standard tiers (codex #4744 r1)', () => {
    for (const tier of ['basic', 'standard']) {
      expect(validateIntent({ ...baseIntent(), services: { lawn: { track: 'st_augustine', tier } }, service_interest_label: 'Lawn Care' }).valid).toBe(false);
    }
    for (const tier of ['enhanced', 'premium']) {
      expect(validateIntent({ ...baseIntent(), services: { lawn: { track: 'st_augustine', tier } }, service_interest_label: 'Lawn Care' }).valid).toBe(true);
    }
  });

  test('oneTimeLawn carries the caller-stated grass track without a recurring lawn key', () => {
    const tracked = {
      ...baseIntent(),
      services: { oneTimeLawn: { treatmentType: 'weed', track: 'bahia', tier: 'standard' } },
      service_interest_label: 'One-Time Weed Treatment',
    };
    expect(validateIntent(tracked).valid).toBe(true);
    const badTrack = {
      ...baseIntent(),
      services: { oneTimeLawn: { treatmentType: 'weed', track: 'centipede' } },
      service_interest_label: 'One-Time Weed Treatment',
    };
    expect(validateIntent(badTrack).valid).toBe(false);
  });

  test('a germanRoach intent prices the severity-tier cleanout, not generic one-time pest', () => {
    const { generateEstimate } = require('../services/pricing-engine');
    const { SPECIALTY } = require('../services/pricing-engine/constants');
    const intent = {
      ...baseIntent(),
      services: { germanRoach: { severity: 'light' } },
      service_interest_label: 'German Roach Cleanout',
    };
    const input = buildEngineInput({
      intent,
      propertyFacts: {
        home: { value: 2100, source: SQFT_SOURCES.COUNTY_ASSESSED, confidence: 'high', rejected: [] },
        lot: { value: 9000, source: SQFT_SOURCES.COUNTY_ASSESSED, confidence: 'high', rejected: [] },
        newConstruction: false,
        tenant: false,
      },
      context: {},
    });
    const result = generateEstimate(input);
    const line = (result.lineItems || []).find((l) => l.service === 'german_roach');
    expect(line).toBeTruthy();
    expect(line.visits).toBe(SPECIALTY.germanRoach.tiers.light.visits);
    expect(line.price).toBe(SPECIALTY.germanRoach.tiers.light.price);
    expect(line.severityWasDefaulted).toBe(false);
    // No generic one-time pest line rides along uninvited.
    expect((result.lineItems || []).some((l) => l.service === 'one_time_pest')).toBe(false);
    // The cleanout lands in the one-time bucket of the draft totals.
    const totals = deriveTotals(result);
    expect(totals.oneTime).toBe(line.price);
    expect(totals.monthly).toBe(0);
  });

  test('palm and flea intents price through the engine with their composed options', () => {
    const { generateEstimate } = require('../services/pricing-engine');
    const factsFixture = () => ({
      home: { value: 2100, source: SQFT_SOURCES.COUNTY_ASSESSED, confidence: 'high', rejected: [] },
      lot: { value: 9000, source: SQFT_SOURCES.COUNTY_ASSESSED, confidence: 'high', rejected: [] },
      newConstruction: false,
      tenant: false,
    });
    // palm: a nutrition intent with a caller-stated count must PRICE (the
    // pricer throws without a count — the required schema keeps that
    // unreachable) and land as a recurring annual line.
    const palmInput = buildEngineInput({
      intent: { ...baseIntent(), services: { palm: { treatmentType: 'nutrition', palmCount: 6 } } },
      propertyFacts: factsFixture(),
      context: {},
    });
    const palmResult = generateEstimate(palmInput);
    const palmLine = (palmResult.lineItems || []).find((l) => l.service === 'palm_injection' || String(l.service || '').includes('palm'));
    expect(palmLine).toBeTruthy();
    expect(palmLine.palmCount).toBe(6);
    expect(Number(palmLine.annual)).toBeGreaterThan(0);
    // flea: the composed complexity/exterior options must reach priceFlea —
    // a moderate+exterior intent prices above the bare light/interior
    // default the old empty schema silently produced.
    const fleaIntent = (fleaServices) => buildEngineInput({
      intent: { ...baseIntent(), services: { flea: fleaServices } },
      propertyFacts: factsFixture(),
      context: {},
    });
    const bare = generateEstimate(fleaIntent({ fleaComplexity: 'light' }));
    const loaded = generateEstimate(fleaIntent({ fleaComplexity: 'heavy', fleaExterior: true }));
    const bareLine = (bare.lineItems || []).find((l) => l.serviceKey === 'flea');
    const loadedLine = (loaded.lineItems || []).find((l) => l.serviceKey === 'flea');
    expect(bareLine).toBeTruthy();
    expect(loadedLine).toBeTruthy();
    expect(loadedLine.total).toBeGreaterThan(bareLine.total);
    // oneTimeLawn: the priced line carries the track the lawn pricer
    // actually used — the coercion guard in classifyLane reads it, so this
    // passthrough is what keeps a coerced paspalum one-off out of green.
    const oneTimeLawnResult = generateEstimate(buildEngineInput({
      intent: { ...baseIntent(), services: { oneTimeLawn: { treatmentType: 'weed', track: 'paspalum' } } },
      propertyFacts: factsFixture(),
      context: {},
    }));
    const otLawnLine = (oneTimeLawnResult.lineItems || []).find((l) => l.service === 'one_time_lawn');
    expect(otLawnLine).toBeTruthy();
    expect(otLawnLine.track).toBe('st_augustine'); // coerced — differs from the intent's paspalum
  });

  test('structural lookup facts and yard-touching water signals reach the engine input without graduated multiplier overrides', () => {
    const facts = {
      home: { value: 1800, source: SQFT_SOURCES.COUNTY_ASSESSED },
      lot: { value: 9000, source: SQFT_SOURCES.COUNTY_ASSESSED },
    };
    const enriched = {
      yearBuilt: 1978,
      constructionMaterial: 'WOOD_FRAME',
      foundationType: 'UNKNOWN',
      roofType: 'TILE',
      waterProximity: 'POND_ON_PROPERTY',
      waterDistance: 'ON_PROPERTY',
      hasDock: true,
      modifiers: { mosquitoWaterMult: 1.75 },
    };
    const input = buildEngineInput({ intent: baseIntent(), propertyFacts: facts, context: {}, lookupEnriched: enriched });
    expect(input.yearBuilt).toBe(1978);
    expect(input.constructionMaterial).toBe('WOOD_FRAME');
    // UNKNOWN merges stay off the input — the engine's own defaults apply.
    expect(input.foundationType).toBeUndefined();
    expect(input.roofType).toBe('TILE');
    // Graduated mosquitoWaterMult is retired (owner 2026-12-01 "mosquito flat 10");
    // structured waterProximity/waterDistance/hasDock flow cleanly instead.
    expect(input.modifierOverrides).toBeUndefined();
    expect(input.waterProximity).toBe('POND_ON_PROPERTY');
    expect(input.waterDistance).toBe('ON_PROPERTY');
    expect(input.hasDock).toBe(true);
    // Dry lookup leaves water fields off the engine input.
    const dry = buildEngineInput({
      intent: baseIntent(),
      propertyFacts: facts,
      context: {},
      lookupEnriched: { waterProximity: 'UNKNOWN', waterDistance: 'UNKNOWN', modifiers: { mosquitoWaterMult: 1.0 } },
    });
    expect(dry.modifierOverrides).toBeUndefined();
    expect(dry.waterProximity).toBeUndefined();
    expect(dry.waterDistance).toBeUndefined();
    expect(dry.hasDock).toBeUndefined();
  });

  test('lookup feature modifiers map to the pest pricing vocabulary from one record', () => {
    const features = draftPriv.lookupFeatureModifiers({
      pool: 'YES', poolCage: 'YES', poolCageSize: 'LARGE',
      shrubDensity: 'HEAVY', landscapeComplexity: 'COMPLEX',
      nearWater: 'CANAL_ADJACENT', treeDensity: 'HEAVY',
    });
    expect(features).toEqual({
      pool: true, poolCage: true, poolCageSize: 'large',
      shrubs: 'HEAVY', complexity: 'COMPLEX', nearWater: true,
    });
    // Deliberately absent from pest features: trees / largeDriveway —
    // retired from pest pricing on main (#2794).
    expect(features.trees).toBeUndefined();
    expect(features.largeDriveway).toBeUndefined();
    // A POSSIBLE pool (satellite-only) is never charged; NONE water isn't wet.
    const uncertain = draftPriv.lookupFeatureModifiers({ pool: 'POSSIBLE', poolCage: 'UNKNOWN', nearWater: 'NONE' });
    expect(uncertain.pool).toBe(false);
    expect(uncertain.poolCage).toBe(false);
    expect(uncertain.nearWater).toBe(false);
    expect(draftPriv.lookupFeatureModifiers(null)).toBeNull();
  });

  test('engine input carries lookup features for residential, never commercial', () => {
    const facts = {
      home: { value: 1800, source: SQFT_SOURCES.COUNTY_ASSESSED },
      lot: { value: 9000, source: SQFT_SOURCES.COUNTY_ASSESSED },
    };
    const enriched = { pool: 'YES', poolCage: 'YES', poolCageSize: 'MEDIUM', treeDensity: 'HEAVY' };
    const residential = buildEngineInput({ intent: baseIntent(), propertyFacts: facts, context: {}, lookupEnriched: enriched });
    expect(residential.features).toMatchObject({ pool: true, poolCage: true, poolCageSize: 'medium' });
    expect(residential.treeDensity).toBe('HEAVY');
    const commercial = buildEngineInput({
      intent: { ...baseIntent(), is_commercial: true, category: 'COMMERCIAL', commercial_risk_type: 'office_low' },
      propertyFacts: facts,
      context: {},
      lookupEnriched: enriched,
    });
    expect(commercial.features).toBeUndefined();
    expect(commercial.treeDensity).toBeUndefined();
  });

  test('treeShrub accepts a caller-stated treeCount and rejects out-of-range counts', () => {
    const withCount = { ...baseIntent(), services: { treeShrub: { treeCount: 12 } }, service_interest_label: 'Tree & Shrub Care' };
    expect(validateIntent(withCount).valid).toBe(true);
    const zero = { ...baseIntent(), services: { treeShrub: { treeCount: 0 } }, service_interest_label: 'Tree & Shrub Care' };
    expect(validateIntent(zero).valid).toBe(false);
    const absurd = { ...baseIntent(), services: { treeShrub: { treeCount: 500 } }, service_interest_label: 'Tree & Shrub Care' };
    expect(validateIntent(absurd).valid).toBe(false);
  });

  test('treeShrub accepts a caller-stated palmCount (disjoint from treeCount) with the same bounds', () => {
    const both = { ...baseIntent(), services: { treeShrub: { treeCount: 3, palmCount: 10 } }, service_interest_label: 'Tree & Shrub Care' };
    expect(validateIntent(both).valid).toBe(true);
    const palmsOnly = { ...baseIntent(), services: { treeShrub: { palmCount: 8 } }, service_interest_label: 'Tree & Shrub Care' };
    expect(validateIntent(palmsOnly).valid).toBe(true);
    const zero = { ...baseIntent(), services: { treeShrub: { palmCount: 0 } }, service_interest_label: 'Tree & Shrub Care' };
    expect(validateIntent(zero).valid).toBe(false);
    const absurd = { ...baseIntent(), services: { treeShrub: { palmCount: 500 } }, service_interest_label: 'Tree & Shrub Care' };
    expect(validateIntent(absurd).valid).toBe(false);
  });

  test('tree_shrub line priced from a defaulted-zero tree count requires review', () => {
    expect(draftPriv.lineRequiresReview({ service: 'tree_shrub', treeCountSource: 'default_zero', annual: 400 })).toBe(true);
    // A real count (caller-stated or density-estimated) does not block.
    expect(draftPriv.lineRequiresReview({ service: 'tree_shrub', treeCountSource: 'explicit', annual: 400 })).toBe(false);
    expect(draftPriv.lineRequiresReview({ service: 'tree_shrub', treeCountSource: 'density_estimate', annual: 400 })).toBe(false);
    // Other services never trip on the tree-count source.
    expect(draftPriv.lineRequiresReview({ service: 'lawn_care', treeCountSource: 'default_zero', annual: 400 })).toBe(false);
  });

  test('street-only locality borrows city and ZIP from one record, never mixed', () => {
    const context = {
      extraction: { property: { service_address: { street_line_1: '123 Example St' } } },
      isExistingCustomer: true,
      customerPhoneAmbiguous: false,
      // Profile has only a ZIP; this call's lead has only a city — the
      // composed locality must not become "Leadville, FL 34999".
      customer: { address_line1: '10 Current Home Rd', city: null, state: 'FL', zip: '34999' },
      lead: { address: null, city: 'Leadville', zip: null },
      leadIsForThisCall: true,
    };
    expect(idxPriv.addressFromContext(context)).toBe('123 Example St, Leadville, FL');
    // Stale lead (not this call's) — profile is the first trusted locality
    // source, and both fields come from it alone.
    context.leadIsForThisCall = false;
    expect(idxPriv.addressFromContext(context)).toBe('123 Example St, FL 34999');
  });
});

// ── Estimator audit hardening: draft phone trust + evidence record boundaries ──
describe('resolveDraftCustomerPhone (transport-verified number outranks the composer)', () => {
  const { resolveDraftCustomerPhone } = draftPriv;

  test('verified caller ID wins over a divergent composer number', () => {
    expect(resolveDraftCustomerPhone(
      { customer_phone: '+19415551234' },
      { phone: '+19415550000' },
    )).toBe('+19415550000');
  });

  test('composer number is the fallback only when the transport has no usable number', () => {
    expect(resolveDraftCustomerPhone({ customer_phone: '+19415551234' }, { phone: null })).toBe('+19415551234');
    expect(resolveDraftCustomerPhone({ customer_phone: '+19415551234' }, {})).toBe('+19415551234');
    // Twilio's ANONYMOUS sentinel is not a usable transport number.
    expect(resolveDraftCustomerPhone({ customer_phone: '+19415551234' }, { phone: 'anonymous' })).toBe('+19415551234');
  });

  test('no usable number on either side resolves null (call-scoped lock path)', () => {
    expect(resolveDraftCustomerPhone({ customer_phone: '555' }, { phone: 'unknown' })).toBe(null);
    expect(resolveDraftCustomerPhone({}, {})).toBe(null);
  });
});

describe('verifyEvidenceQuotes — per-record haystacks (no stitching across sources)', () => {
  const { verifyEvidenceQuotes } = draftPriv;
  const context = {
    transcript: 'Caller: I need quarterly pest control for my house on Example Street.',
    smsThread: [{ body: 'Also can you send the estimate today please' }],
  };

  test('a verbatim quote inside one record verifies', () => {
    expect(verifyEvidenceQuotes({ evidence: [{ quote: 'quarterly pest control for my house' }] }, context))
      .toEqual({ total: 1, unverified: 0 });
    expect(verifyEvidenceQuotes({ evidence: [{ quote: 'send the estimate today' }] }, context))
      .toEqual({ total: 1, unverified: 0 });
  });

  test('a quote stitched across the transcript/SMS boundary does NOT verify', () => {
    expect(verifyEvidenceQuotes({ evidence: [{ quote: 'Example Street. Also can you send' }] }, context))
      .toEqual({ total: 1, unverified: 1 });
  });

  test('a quote stitched across two SMS records does NOT verify', () => {
    const twoSms = { transcript: '', smsThread: [{ body: 'alpha budget is fine' }, { body: 'beta works for tuesday' }] };
    expect(verifyEvidenceQuotes({ evidence: [{ quote: 'is fine beta works' }] }, twoSms))
      .toEqual({ total: 1, unverified: 1 });
  });
});

describe('verifyEvidenceQuotes — SMS-origin per-message records (transcriptRecords)', () => {
  const { verifyEvidenceQuotes } = draftPriv;
  // buildSmsThreadContext joins the whole thread into `transcript` for the
  // composer prompt and supplies transcriptRecords for verification.
  const smsContext = {
    transcript: '[Customer] can you treat my lawn for weeds\n[Customer] the gate code is 4321 by the way',
    transcriptRecords: ['can you treat my lawn for weeds', 'the gate code is 4321 by the way'],
    smsThread: [],
  };

  test('a quote inside ONE message verifies', () => {
    expect(verifyEvidenceQuotes({ evidence: [{ quote: 'treat my lawn for weeds' }] }, smsContext))
      .toEqual({ total: 1, unverified: 0 });
  });

  test('a quote stitched across two messages does NOT verify, even though the joined transcript contains it', () => {
    expect(verifyEvidenceQuotes({ evidence: [{ quote: 'for weeds the gate code' }] }, smsContext))
      .toEqual({ total: 1, unverified: 1 });
  });
});

describe('Tree & Shrub measurement inputs reach the agent draft engine input', () => {
  const { generateEstimate } = require('../services/pricing-engine');

  test('lookup bed area + palm count are forwarded (residential only)', () => {
    const facts = {
      home: { value: 2000, source: SQFT_SOURCES.COUNTY_ASSESSED },
      lot: { value: 9000, source: SQFT_SOURCES.COUNTY_ASSESSED },
    };
    const enriched = { estimatedBedAreaSf: 2600, bedAreaConfidence: 88, estimatedPalmCount: 8, shrubDensity: 'HEAVY', aiConfidence: 88 };
    const input = buildEngineInput({ intent: baseIntent(), propertyFacts: facts, context: {}, lookupEnriched: enriched });
    expect(input.estimatedBedAreaSf).toBe(2600);
    // The AI palm estimate is NOT forwarded: property.palmCount is a
    // green-lane fallback for palm-INJECTION pricing (resolvePalmCount sets
    // requiresManualReview false), so forwarding it would auto-price
    // per-palm injections nobody measured.
    expect(input.palmCount).toBeUndefined();

    // Commercial prices off footprint/risk-type, not homeowner measurements.
    const commercial = buildEngineInput({
      intent: { ...baseIntent(), is_commercial: true, category: 'COMMERCIAL' },
      propertyFacts: facts,
      context: {},
      lookupEnriched: enriched,
    });
    expect(commercial.estimatedBedAreaSf).toBeUndefined();
  });

  test('a T&S quote off that input stops using the LOW-confidence bed fallback', () => {
    const facts = {
      home: { value: 2000, source: SQFT_SOURCES.COUNTY_ASSESSED },
      lot: { value: 9000, source: SQFT_SOURCES.COUNTY_ASSESSED },
    };
    const withBedArea = buildEngineInput({
      intent: { ...baseIntent(), services: { treeShrub: {} } },
      propertyFacts: facts,
      context: {},
      lookupEnriched: { estimatedBedAreaSf: 2600, bedAreaConfidence: 88, aiConfidence: 88 },
    });
    const ts = generateEstimate({ ...withBedArea, services: { treeShrub: { tier: 'standard' } } })
      .lineItems.find((li) => li.service === 'tree_shrub');
    expect(ts.bedArea).toBe(2600);
    // Truthful provenance: AI-derived, not an operator measurement.
    expect(ts.bedAreaSource).toBe('estimated');
    expect(ts.pricingConfidence).toBe('medium');
    expect(ts.manualReviewReasons).not.toContain('missing_bed_area_fallback');

    // Without it, the same property falls to the fallback the audit found.
    const withoutBedArea = buildEngineInput({
      intent: { ...baseIntent(), services: { treeShrub: {} } },
      propertyFacts: facts,
      context: {},
      lookupEnriched: {},
    });
    const tsFallback = generateEstimate({ ...withoutBedArea, services: { treeShrub: { tier: 'standard' } } })
      .lineItems.find((li) => li.service === 'tree_shrub');
    expect(tsFallback.bedAreaSource).toBe('lot_based');
  });
});

describe('Tree & Shrub palm count from the lookup (owner ruling 2026-10-05)', () => {
  const { generateEstimate } = require('../services/pricing-engine');
  const constants = require('../services/pricing-engine/constants');
  const facts = {
    home: { value: 2000, source: SQFT_SOURCES.COUNTY_ASSESSED },
    lot: { value: 9000, source: SQFT_SOURCES.COUNTY_ASSESSED },
  };
  const trusted = { estimatedBedAreaSf: 2600, bedAreaConfidence: 88, aiConfidence: 88, palmCountConfidence: 90 };
  const build = (services, lookupEnriched, extra = {}) => buildEngineInput({
    intent: { ...baseIntent(), services, ...extra }, propertyFacts: facts, context: {}, lookupEnriched,
  });
  const originalReserve = { ...constants.TREE_SHRUB.routinePalmCareReserve };
  afterEach(() => { constants.TREE_SHRUB.routinePalmCareReserve = { ...originalReserve }; });

  test('a trusted palm count lands on the T&S line only, on a copy of the intent services', () => {
    const intent = { ...baseIntent(), services: { treeShrub: { tier: 'standard' }, palmInjection: { palmCount: 3 } } };
    const input = buildEngineInput({ intent, propertyFacts: facts, context: {}, lookupEnriched: { ...trusted, estimatedPalmCount: 8 } });
    expect(input.services.treeShrub.palmCount).toBe(8);
    expect(input.services.treeShrub.palmCountUnverified).toBeUndefined();
    // Never the property level, and the palm injection line is untouched.
    expect(input.palmCount).toBeUndefined();
    expect(input.services.palmInjection).toEqual({ palmCount: 3 });
    // The intent itself is never mutated.
    expect(intent.services.treeShrub).toEqual({ tier: 'standard' });
  });

  test('a palm injection line prices identically with or without the lookup count', () => {
    const inj = { treatmentType: 'insecticide', palmSize: 'medium' };
    // An injection line with no measured count must still demand one — the
    // lookup count never leaks to it through property.palmCount.
    expect(() => generateEstimate(build({ treeShrub: { tier: 'standard' }, palmInjection: inj }, { ...trusted, estimatedPalmCount: 8 })))
      .toThrow(/Palm count is required/);
    const services = { treeShrub: { tier: 'standard' }, palmInjection: { ...inj, palmCount: 3 } };
    const withCount = generateEstimate(build(services, { ...trusted, estimatedPalmCount: 8 }));
    const without = generateEstimate(build(services, {}));
    const palm = (est) => est.lineItems.find((li) => li.service === 'palm_injection');
    expect(palm(withCount)).toEqual(palm(without));
  });

  test('a caller-stated palm count is never overwritten, and no flag is set', () => {
    const input = build({ treeShrub: { palmCount: 4 } }, { ...trusted, estimatedPalmCount: 8 });
    expect(input.services.treeShrub.palmCount).toBe(4);
    expect(input.services.treeShrub.palmCountUnverified).toBeUndefined();
  });

  test.each([
    ['no lookup at all', null],
    ['a distrusted count (low confidence)', { ...trusted, estimatedPalmCount: 8, palmCountConfidence: 10 }],
    ['a legacy payload with no confidence stamp', { estimatedBedAreaSf: 2600, estimatedPalmCount: 8 }],
    ['a palm verify flag', { ...trusted, estimatedPalmCount: 8, fieldVerifyFlags: [{ field: 'palmCount' }] }],
    ['an over-bound count', { ...trusted, estimatedPalmCount: 500 }],
    ['a fractional count', { ...trusted, estimatedPalmCount: 7.5 }],
  ])('%s → palmCountUnverified, no palm count', (_label, lookup) => {
    const input = build({ treeShrub: { tier: 'standard' } }, lookup);
    expect(input.services.treeShrub.palmCount).toBeUndefined();
    expect(input.services.treeShrub.palmCountUnverified).toBe(true);
  });

  // Real payloads: the lookup merge stamps the field confidence, and
  // buildEnrichedProfile carries it — nothing here hand-builds a stamp.
  const realLookup = (analysis) => {
    const lookup = require('../routes/property-lookup-v2');
    const merged = analysis ? lookup._private.mergeAiAnalyses(analysis) : null;
    // A full property record: with none, the profile carries the global 'all'
    // verify flag and the draft builder drops the whole payload.
    const record = {
      formattedAddress: '1 Example St', squareFootage: 2000, lotSize: 9000, yearBuilt: 2005,
      constructionMaterial: 'BLOCK', foundationType: 'SLAB', roofType: 'SHINGLE',
      bedrooms: 3, bathrooms: 2, stories: 1, propertyType: 'Single Family',
    };
    return lookup.buildEnrichedProfile(record, merged, 27.1, -82.4);
  };

  test('a real confident zero from the lookup merge means no palms: nothing set, no flag', () => {
    const zero = realLookup([{ provider: 'claude', analysis: { confidenceScore: 90, estimatedPalmCount: 0 } }]);
    expect(zero.palmCountConfidence).toBe(90);
    const input = build({ treeShrub: { tier: 'standard' } }, zero);
    expect(input.services.treeShrub).toEqual({ tier: 'standard' });
  });

  test('real zeros that are NOT trusted still flag: low confidence, a conflicting read, and no AI at all', () => {
    const lowConf = realLookup([{ provider: 'claude', analysis: { confidenceScore: 10, estimatedPalmCount: 0 } }]);
    expect(build({ treeShrub: {} }, lowConf).services.treeShrub.palmCountUnverified).toBe(true);
    // Primary read says 0, a second provider saw 9 palms: the merge zeroes the stamp.
    const conflict = realLookup([
      { provider: 'claude', analysis: { confidenceScore: 92, estimatedPalmCount: 0 } },
      { provider: 'openai', analysis: { confidenceScore: 90, estimatedPalmCount: 9 } },
    ]);
    expect(conflict.palmCountConfidence).toBe(0);
    expect(build({ treeShrub: {} }, conflict).services.treeShrub.palmCountUnverified).toBe(true);
    // The profile's synthetic zero when no AI ran carries no stamp.
    const noAi = realLookup(null);
    expect(build({ treeShrub: {} }, noAi).services.treeShrub.palmCountUnverified).toBe(true);
  });

  test('a stamped zero carries no palmCountTrusted verdict, so the estimator prefill is unchanged', () => {
    const zero = realLookup([{ provider: 'claude', analysis: { confidenceScore: 90, estimatedPalmCount: 0 } }]);
    expect(zero.palmCountTrusted).toBeUndefined();
    const seven = realLookup([{ provider: 'claude', analysis: { confidenceScore: 90, estimatedPalmCount: 7 } }]);
    expect(seven.palmCountTrusted).toBe(true);
    expect(build({ treeShrub: {} }, seven).services.treeShrub.palmCount).toBe(7);
  });

  test('commercial and non-T&S drafts are left alone', () => {
    const commercial = build({ treeShrub: {} }, { ...trusted, estimatedPalmCount: 8 }, { is_commercial: true, category: 'COMMERCIAL' });
    expect(commercial.services.treeShrub).toEqual({});
    const noTs = build({ pest: {} }, { ...trusted, estimatedPalmCount: 8 });
    expect(noTs.services).toEqual({ pest: {} });
  });

  test('end to end: the forwarded count prices as service-line palms; an unverified zero goes to review', () => {
    constants.TREE_SHRUB.routinePalmCareReserve = { perPalmAnnual: 16, minutesPerPalmVisit: 1.5, largePalmFactor: 2.5 };
    const tsLine = (est) => est.lineItems.find((li) => li.service === 'tree_shrub');
    const priced = tsLine(generateEstimate(build({ treeShrub: { tier: 'standard', treeCount: 2 } }, { ...trusted, estimatedPalmCount: 8 })));
    expect(priced.palmCount).toBe(8);
    expect(priced.palmCountSource).toBe('service_line');
    expect(priced.manualReviewReasons).not.toContain('palm_count_unverified');
    expect(draftPriv.lineRequiresReview(priced)).toBe(false);

    const unverified = tsLine(generateEstimate(build({ treeShrub: { tier: 'standard', treeCount: 2 } }, { ...trusted })));
    expect(unverified.palmCount).toBe(0);
    expect(unverified.manualReviewReasons).toContain('palm_count_unverified');
    expect(unverified.warnings).toContain('Palm count not verified; count palms on the aerial photo before sending.');
    expect(draftPriv.lineRequiresReview(unverified)).toBe(true);

    const noPalms = tsLine(generateEstimate(build({ treeShrub: { tier: 'standard', treeCount: 2 } },
      realLookup([{ provider: 'claude', analysis: { confidenceScore: 90, estimatedPalmCount: 0 } }]))));
    expect(noPalms.manualReviewReasons).not.toContain('palm_count_unverified');
    expect(draftPriv.lineRequiresReview(noPalms)).toBe(false);
  });

  describe('satellite palm count goes to review (owner 2026-10-23)', () => {
    const { flagLookupPalmCountForReview } = require('../services/estimator-engine/lookup-palm-review');
    const { treeShrubPalmProvenanceForReplay } = require('../services/estimate-tree-shrub-knob-replay');
    const tsOf = (est) => est.lineItems.find((li) => li.service === 'tree_shrub');
    const draftFor = (services, lookup) => {
      const input = build(services, lookup);
      return { input, result: flagLookupPalmCountForReview(input, generateEstimate(input)) };
    };

    test('a trusted lookup count keeps pricing and carries the review reason, and the lane goes yellow', () => {
      constants.TREE_SHRUB.routinePalmCareReserve = { perPalmAnnual: 16, minutesPerPalmVisit: 1.5, largePalmFactor: 2.5 };
      const services = { treeShrub: { tier: 'standard', treeCount: 2 } };
      const { result } = draftFor(services, { ...trusted, estimatedPalmCount: 8 });
      const plain = tsOf(generateEstimate(build(services, { ...trusted, estimatedPalmCount: 8 })));
      const line = tsOf(result);
      expect(line.palmCount).toBe(8);
      expect(line.palmCountSource).toBe('service_line');
      expect(line.annual).toBe(plain.annual);
      expect(line.manualReviewReasons).toContain('palm_count_unverified');
      expect(line.warnings.some((w) => /satellite image/.test(w) && /aerial photo/.test(w))).toBe(true);
      expect(result.pricingMetadata.manualReviewReasons).toContain('palm_count_unverified');
      expect(draftPriv.lineRequiresReview(line)).toBe(true);
      const { lane, reasons } = classifyLane({
        intent: { ...baseIntent(), services },
        propertyFacts: facts, engineResult: result, totals: deriveTotals(result),
        comps: { samples: 10, median: 1, outlier: false, insufficient: true }, calibration: [],
        context: { isExistingCustomer: false, extractionSource: 'enriched', transcript: 'Caller: tree and shrub please.', smsThread: [] },
      });
      expect(lane).toBe(LANES.YELLOW);
      expect(reasons.some((r) => /palm count \(8\) came from the satellite image/.test(r) && /aerial photo/.test(r))).toBe(true);
    });

    test('a caller-stated count gets no flag even when the lookup also has one', () => {
      const { result } = draftFor({ treeShrub: { tier: 'standard', treeCount: 2, palmCount: 4 } }, { ...trusted, estimatedPalmCount: 8 });
      const line = tsOf(result);
      expect(line.palmCount).toBe(4);
      expect(line.palmCountFromLookup).toBeUndefined();
      expect(line.manualReviewReasons).not.toContain('palm_count_unverified');
      expect(draftPriv.lineRequiresReview(line)).toBe(false);
    });

    test('zero and untrusted counts behave as before: a trusted zero stays clean, an untrusted one flags once in the pricer', () => {
      const zero = draftFor({ treeShrub: { tier: 'standard', treeCount: 2 } },
        realLookup([{ provider: 'claude', analysis: { confidenceScore: 90, estimatedPalmCount: 0 } }]));
      expect(tsOf(zero.result).manualReviewReasons).not.toContain('palm_count_unverified');
      const untrusted = draftFor({ treeShrub: { tier: 'standard', treeCount: 2 } }, { ...trusted, estimatedPalmCount: 8, palmCountConfidence: 10 });
      expect(tsOf(untrusted.result).palmCount).toBe(0);
      expect(tsOf(untrusted.result).manualReviewReasons.filter((r) => r === 'palm_count_unverified')).toHaveLength(1);
      expect(tsOf(untrusted.result).warnings).toContain('Palm count not verified; count palms on the aerial photo before sending.');
    });

    test('replaying a sent draft (stored engineInputs through the pricer) does not gain the flag', () => {
      const { input } = draftFor({ treeShrub: { tier: 'standard', treeCount: 2 } }, { ...trusted, estimatedPalmCount: 8 });
      expect(input.services.treeShrub.palmCountFromLookup).toBe(true);
      const stored = JSON.parse(JSON.stringify(input));
      const replayed = tsOf(generateEstimate(stored));
      expect(replayed.palmCount).toBe(8);
      expect(replayed.manualReviewReasons).not.toContain('palm_count_unverified');
      expect(draftPriv.lineRequiresReview(replayed)).toBe(false);
    });

    test('the stored palm provenance is unchanged by the flag', () => {
      const { result } = draftFor({ treeShrub: { tier: 'standard', treeCount: 2 } }, { ...trusted, estimatedPalmCount: 8 });
      expect(treeShrubPalmProvenanceForReplay({ engineResult: result, result })).toBe('service_line');
    });

    test('the send gate reads the priced satellite count off a stored or recomputed draft, and nothing off a caller-stated line', () => {
      const { satellitePalmCountToConfirm } = require('../services/estimator-engine/lookup-palm-review');
      const stored = (result) => JSON.parse(JSON.stringify({ engineResult: result }));
      const { input, result } = draftFor({ treeShrub: { tier: 'standard', treeCount: 2 } }, { ...trusted, estimatedPalmCount: 8 });
      expect(satellitePalmCountToConfirm(stored(result))).toBe(8);
      // A recompute from engineInputs drops the review reason but still prices the satellite count.
      expect(satellitePalmCountToConfirm(stored(generateEstimate(JSON.parse(JSON.stringify(input)))))).toBe(8);
      const caller = draftFor({ treeShrub: { tier: 'standard', treeCount: 2, palmCount: 4 } }, { ...trusted, estimatedPalmCount: 8 });
      expect(satellitePalmCountToConfirm(stored(caller.result))).toBeNull();
      expect(satellitePalmCountToConfirm({})).toBeNull();
    });
  });
});

describe('lookup bed areas carry their confidence into the agent draft', () => {
  const facts = {
    home: { value: 2000, source: SQFT_SOURCES.COUNTY_ASSESSED },
    lot: { value: 9000, source: SQFT_SOURCES.COUNTY_ASSESSED },
  };
  const build = (enriched) => buildEngineInput({
    intent: baseIntent(), propertyFacts: facts, context: {}, lookupEnriched: enriched,
  });

  test('a confident read forwards; a low-confidence one does not', () => {
    expect(build({ estimatedBedAreaSf: 2600, bedAreaConfidence: 82, aiConfidence: 82 }).estimatedBedAreaSf).toBe(2600);
    // The lookup's own copy calls <60 low-confidence — priceTreeShrub would
    // otherwise stamp it medium-confidence with no review reason.
    expect(build({ estimatedBedAreaSf: 2600, bedAreaConfidence: 41, aiConfidence: 41 }).estimatedBedAreaSf).toBeUndefined();
    // Bed area is a NEW consumption, so it fails closed without a score —
    // an unscored area would become a medium-confidence price on no evidence.
    expect(build({ estimatedBedAreaSf: 2600 }).estimatedBedAreaSf).toBeUndefined();
  });

  test('a field-verify flag on the bed area or the imagery it came from disqualifies it', () => {
    expect(build({
      estimatedBedAreaSf: 2600, bedAreaConfidence: 90, aiConfidence: 90,
      fieldVerifyFlags: [{ field: 'estimatedBedAreaSf', reason: 'obstructed', priority: 'HIGH' }],
    }).estimatedBedAreaSf).toBeUndefined();
    // Stale/conflicting imagery is flagged on the turf read, but the bed area
    // came from that same picture.
    expect(build({
      estimatedBedAreaSf: 2600, bedAreaConfidence: 90, aiConfidence: 90,
      fieldVerifyFlags: [{ field: 'estimatedTurfSf', reason: 'stale imagery', priority: 'HIGH' }],
    }).estimatedBedAreaSf).toBeUndefined();
    // An unrelated flag does not.
    expect(build({
      estimatedBedAreaSf: 2600, bedAreaConfidence: 90, aiConfidence: 90,
      fieldVerifyFlags: [{ field: 'yearBuilt', reason: 'county mismatch', priority: 'LOW' }],
    }).estimatedBedAreaSf).toBe(2600);
  });
});

describe('the lookup turf estimate reaches the agent draft engine input', () => {
  const { generateEstimate } = require('../services/pricing-engine');
  const facts = {
    home: { value: 2000, source: SQFT_SOURCES.COUNTY_ASSESSED },
    lot: { value: 9000, source: SQFT_SOURCES.COUNTY_ASSESSED },
  };
  const build = (enriched, extra = {}) => buildEngineInput({
    intent: baseIntent(), propertyFacts: facts, context: {}, lookupEnriched: enriched, ...extra,
  });
  const lawnServices = { lawn: { track: 'st_augustine', tier: 'enhanced', lawnFreq: 9 } };

  test('a trusted vision estimate forwards with its provenance (residential only)', () => {
    const input = build({ estimatedTurfSf: 4200, turfSource: 'vision', aiConfidence: 88 });
    expect(input.estimatedTurfSf).toBe(4200);
    expect(input.turfSource).toBe('vision');
    expect(input.turfCappedToParcel).toBe(false);

    // Commercial prices off footprint/risk-type, not homeowner measurements.
    const commercial = buildEngineInput({
      intent: { ...baseIntent(), is_commercial: true, category: 'COMMERCIAL' },
      propertyFacts: facts,
      context: {},
      lookupEnriched: { estimatedTurfSf: 4200, turfSource: 'vision', aiConfidence: 88 },
    });
    expect(commercial.estimatedTurfSf).toBeUndefined();
  });

  test('a lawn draft prices from the AI measurement, not the lot heuristic', () => {
    const withTurf = build({ estimatedTurfSf: 4200, turfSource: 'vision', aiConfidence: 88 });
    const lawn = generateEstimate({ ...withTurf, services: lawnServices })
      .lineItems.find((li) => li.service === 'lawn_care');
    expect(lawn.lawnSqFt).toBe(4200);
    expect(lawn.turfBasis).toBe('estimatedTurfSf');

    // Without the forwarding, the same property fell to the lot heuristic —
    // the exact miss the owner reported (2026-08-27).
    const withoutTurf = build({});
    const lawnFallback = generateEstimate({ ...withoutTurf, services: lawnServices })
      .lineItems.find((li) => li.service === 'lawn_care');
    expect(['lotFallback', 'legacyHardscapeEstimate', 'plausibleMaxTurfCap'])
      .toContain(lawnFallback.turfBasis);
  });

  test('a saved profile measurement still beats the AI estimate', () => {
    const input = build(
      { estimatedTurfSf: 4200, turfSource: 'vision', aiConfidence: 88 },
      {
        context: { customer: { property_sqft: 5000 } },
        profileDescribesQuotedProperty: true,
      },
    );
    expect(input.measuredTurfSf).toBe(5000);
    const lawn = generateEstimate({ ...input, services: lawnServices })
      .lineItems.find((li) => li.service === 'lawn_care');
    expect(lawn.lawnSqFt).toBe(5000);
    expect(lawn.turfBasis).toBe('measuredTurfSf');
  });

  test('provenance is preserved: county seeds grade as county, parcel clamps keep their flag', () => {
    // A county-prior seed must never price (or display) as a satellite
    // measurement — computeTurfArea grades it LOW + field-verify.
    const county = build({ estimatedTurfSf: 3000, turfSource: 'county_prior', aiConfidence: 80 });
    expect(county.turfSource).toBe('county_prior');
    const countyLawn = generateEstimate({ ...county, services: lawnServices })
      .lineItems.find((li) => li.service === 'lawn_care');
    expect(countyLawn.turfBasis).toBe('countyPrior');

    // A parcel-clamped vision figure carries the clamp so downstream display
    // reads "estimated from property records", not "AI satellite".
    const capped = build({
      estimatedTurfSf: 3267, turfSource: 'vision', turfCappedToParcel: true, aiConfidence: 88,
    });
    expect(capped.turfCappedToParcel).toBe(true);
    const cappedResult = generateEstimate({ ...capped, services: lawnServices });
    expect(cappedResult.property.turfFlags).toContain('TURF_CAPPED_TO_PARCEL');
  });

  test('an untrusted read forwards nothing and the heuristic fallback stands', () => {
    // The lookup flagged its own turf read.
    expect(build({
      estimatedTurfSf: 4200, turfSource: 'vision', aiConfidence: 90,
      fieldVerifyFlags: [{ field: 'estimatedTurfSf', reason: 'stale imagery', priority: 'HIGH' }],
    }).estimatedTurfSf).toBeUndefined();
    // Inadequate overall confidence.
    expect(build({ estimatedTurfSf: 4200, turfSource: 'vision', aiConfidence: 41 }).estimatedTurfSf)
      .toBeUndefined();
    // A wrong-premises lookup rejects the whole payload, turf included.
    expect(build({
      estimatedTurfSf: 4200, turfSource: 'vision', aiConfidence: 90,
      fieldVerifyFlags: [{ field: 'address', reason: 'snapped premise', priority: 'HIGH' }],
    }).estimatedTurfSf).toBeUndefined();
  });

  test('a unit/suite scope with a cleared lot keeps the parcel estimate out', () => {
    // The lookup measured the development's master parcel, not the unit.
    const input = buildEngineInput({
      intent: baseIntent(),
      propertyFacts: { ...facts, lot: { value: null, source: 'not_applicable:common_master_parcel', confidence: 'high' } },
      context: {},
      lookupEnriched: { estimatedTurfSf: 4200, turfSource: 'vision', aiConfidence: 88 },
    });
    expect(input.estimatedTurfSf).toBeUndefined();
    expect(input.turfSource).toBeUndefined();
  });
});

describe('global lookup verification failures disqualify every derived input', () => {
  const { lookupBedAreaIsTrustworthy, lookupFeaturesAreTrustworthy } = require('../services/lookup-confidence');
  const base = { estimatedBedAreaSf: 2600, bedAreaConfidence: 95, aiConfidence: 95, pool: 'YES' };

  test("an 'address' flag (geocoder snapped to another premise) rejects both", () => {
    const enriched = { ...base, fieldVerifyFlags: [{ field: 'address', reason: 'snapped premise', priority: 'HIGH' }] };
    expect(lookupBedAreaIsTrustworthy(enriched)).toBe(false);
    expect(lookupFeaturesAreTrustworthy(enriched)).toBe(false);
  });

  test("an 'all' flag (no property record, every dimension estimated) rejects both", () => {
    const enriched = { ...base, fieldVerifyFlags: [{ field: 'all', reason: 'no record', priority: 'HIGH' }] };
    expect(lookupBedAreaIsTrustworthy(enriched)).toBe(false);
    expect(lookupFeaturesAreTrustworthy(enriched)).toBe(false);
  });

  test('an unrelated field flag still passes both', () => {
    const enriched = { ...base, fieldVerifyFlags: [{ field: 'yearBuilt', reason: 'county mismatch', priority: 'LOW' }] };
    expect(lookupBedAreaIsTrustworthy(enriched)).toBe(true);
    // Features keep the lenient rule (already consumed pre-lane); bed area
    // does not (new consumption).
    expect(lookupFeaturesAreTrustworthy({ pool: 'YES' })).toBe(true);
    expect(lookupBedAreaIsTrustworthy({ estimatedBedAreaSf: 2600 })).toBe(false);
    expect(lookupFeaturesAreTrustworthy(enriched)).toBe(true);
  });
});

describe('a global verification failure drops the whole enriched payload', () => {
  test("an 'address' flag stops another parcel's data steering the draft", () => {
    const facts = {
      home: { value: 2000, source: SQFT_SOURCES.COUNTY_ASSESSED },
      lot: { value: 9000, source: SQFT_SOURCES.COUNTY_ASSESSED },
    };
    const enriched = {
      estimatedBedAreaSf: 5000, aiConfidence: 95, pool: 'YES', poolCage: 'YES',
      treeDensity: 'HEAVY', yearBuilt: 1965, constructionMaterial: 'WOOD_FRAME', roofType: 'TILE',
      modifiers: { mosquitoWaterMult: 1.75 },
      fieldVerifyFlags: [{ field: 'address', reason: 'snapped premise', priority: 'HIGH' }],
    };
    const input = buildEngineInput({ intent: baseIntent(), propertyFacts: facts, context: {}, lookupEnriched: enriched });
    expect(input.estimatedBedAreaSf).toBeUndefined();
    expect(input.features).toBeUndefined();
    expect(input.treeDensity).toBeUndefined();
    expect(input.yearBuilt).toBeUndefined();
    expect(input.constructionMaterial).toBeUndefined();
    expect(input.roofType).toBeUndefined();
    expect(input.modifierOverrides).toBeUndefined();
    // The arbitrated facts carry their own per-field provenance and stand.
    expect(input.homeSqFt).toBe(2000);
    expect(input.lotSqFt).toBe(9000);
  });
});

describe('wrong-premise parcel signals are stripped before property-fact arbitration', () => {
  const { _private: idxPriv } = require('../services/estimator-engine/index');
  const usable = idxPriv?.parcelSignalsDescribeGatheredAddress;

  test('a global verify flag or a snapped record audit disqualifies the parcel signals', () => {
    if (!usable) return;
    // 'address' flag: the geocoder snapped to a different premise — the
    // county record's home/lot describe the SNAPPED parcel, and arbitrated
    // in as 'county' facts they would green-lane a draft for the wrong house.
    expect(usable({
      enriched: { fieldVerifyFlags: [{ field: 'address', reason: 'snapped', priority: 'HIGH' }] },
      propertyRecord: { squareFootage: 2400 },
    })).toBe(false);
    // Audit marker on the record itself survives an enrichment failure.
    expect(usable({
      enriched: null,
      propertyRecord: { squareFootage: 2400, _addressAudit: { snappedRecord: { typed: '123', record: '125' } } },
    })).toBe(false);
    // Clean lookups keep their record.
    expect(usable({
      enriched: { fieldVerifyFlags: [{ field: 'stories', reason: 'weak', priority: 'HIGH' }] },
      propertyRecord: { squareFootage: 2400, _addressAudit: { hasExactMatch: true } },
    })).toBe(true);
    expect(usable({ enriched: null, propertyRecord: { squareFootage: 2400 } })).toBe(true);
  });
});

describe("an 'all' flag on an AI-backed record does NOT strip the parcel (r7)", () => {
  const { _private: idxPriv } = require('../services/estimator-engine/index');
  const usable = idxPriv?.parcelSignalsDescribeGatheredAddress;

  test("only wrong-premise signals strip; the AI-backed 'all' record arbitrates as a reviewable low-confidence fact", () => {
    if (!usable) return;
    // MEDIUM 'all' = record from AI web search for the RIGHT address —
    // source-arbitration grades its dimensions LOOKUP_ESTIMATE (yellow
    // draft), so stripping would turn a promised quote red for no premise
    // doubt.
    expect(usable({
      enriched: { fieldVerifyFlags: [{ field: 'all', reason: 'Property data sourced from AI web search — verify key dimensions on site', priority: 'MEDIUM' }] },
      propertyRecord: { squareFootage: 2100, _source: 'ai' },
    })).toBe(true);
    // 'address' still strips.
    expect(usable({
      enriched: { fieldVerifyFlags: [{ field: 'address', reason: 'snapped', priority: 'HIGH' }, { field: 'all', reason: 'ai', priority: 'MEDIUM' }] },
      propertyRecord: { squareFootage: 2100 },
    })).toBe(false);
  });
});

describe('bed-area trust keys off FIELD-level confidence, not the blended average (pre-push P1)', () => {
  const { lookupBedAreaIsTrustworthy } = require('../services/lookup-confidence');

  test('a gap-filled bed area from a lone low-confidence provider cannot ride a high blended score', () => {
    // mergeAiAnalyses stamps bedAreaConfidence = max confidence among the
    // providers that reported the WINNING value. Two 90s that omitted the
    // bed area can hold the blended average at 73 while the only actual
    // bed-area read scored 40 — that read must not price.
    expect(lookupBedAreaIsTrustworthy({
      estimatedBedAreaSf: 2600, bedAreaConfidence: 40, aiConfidence: 73,
    })).toBe(false);
    // A missing stamp (legacy cached payloads merged before the stamp
    // existed) fails closed — new consumption, no invented trust.
    expect(lookupBedAreaIsTrustworthy({
      estimatedBedAreaSf: 2600, aiConfidence: 88,
    })).toBe(false);
    // Stamped and confident → prices.
    expect(lookupBedAreaIsTrustworthy({
      estimatedBedAreaSf: 2600, bedAreaConfidence: 88, aiConfidence: 88,
    })).toBe(true);
  });
});

describe('r8: materially divergent bed-area readings never stamp trustworthy', () => {
  const { lookupBedAreaIsTrustworthy } = require('../services/lookup-confidence');

  test('a zeroed divergence stamp fails the predicate regardless of provider confidence', () => {
    // mergeAiAnalyses zeroes _bedAreaConfidence when providers disagree by
    // >25% of the larger reading — the winner was sort order, not a
    // measurement.
    expect(lookupBedAreaIsTrustworthy({
      estimatedBedAreaSf: 2600, bedAreaConfidence: 0, aiConfidence: 92,
    })).toBe(false);
  });
});
