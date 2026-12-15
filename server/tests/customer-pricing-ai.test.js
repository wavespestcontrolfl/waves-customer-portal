const {
  buildCustomerPricingResponse,
  inferRequestedServices,
  serviceKeyFromText,
} = require('../services/customer-pricing-ai');

function dbForTables(tables = {}) {
  return (table) => {
    const rows = tables[table] || [];
    const q = {
      where() { return q; },
      whereNotIn() { return q; },
      orWhereNull() { return q; },
      leftJoin() { return q; },
      select() { return rows; },
      limit() { return rows; },
      first() { return rows[0] || null; },
      columnInfo() {
        return table === 'scheduled_services' ? { is_recurring: {} } : {};
      },
    };
    return q;
  };
}

function activePlanDb(customerId, serviceTypes, tier = 'Bronze') {
  return dbForTables({
    customers: [{ id: customerId, active: true, waveguard_tier: tier, monthly_rate: 55 }],
    scheduled_services: serviceTypes.map((service_type, index) => ({
      id: `svc-${index + 1}`,
      service_type,
      scheduled_date: FUTURE_SCHEDULED_DATE,
      status: 'scheduled',
      is_recurring: true,
    })),
  });
}

// Recurring-plan rows must be UPCOMING to count as live obligations (the
// ownership loader applies the lifecycle evidence unconditionally) — compute
// the date so the suite never ages out.
const FUTURE_SCHEDULED_DATE = new Date(Date.now() + 90 * 24 * 3600 * 1000).toISOString().slice(0, 10);

// property_sqft is TREATED LAWN AREA by schema, so a building footprint can
// only come from the lookup — these fixtures carry the address every real
// customer row has so that lookup can run.
const propertyCustomer = (overrides = {}) => ({
  id: 'cust-1',
  waveguard_tier: 'Bronze',
  monthly_rate: 55,
  property_sqft: 2200,
  lot_sqft: 7000,
  lawn_type: 'St. Augustine',
  address_line1: '123 Gulf Dr',
  city: 'Sarasota',
  state: 'FL',
  zip: '34236',
  ...overrides,
});

describe('customer pricing AI helpers', () => {
  test('infers services from natural language', () => {
    expect(serviceKeyFromText('I am interested in adding lawn care')).toBe('lawn_care');
    expect(inferRequestedServices('Can you price mosquito service?', new Set())).toEqual(['mosquito']);
    expect(inferRequestedServices('Can you add rodent bait stations?', new Set())).toEqual(['rodent_bait']);
  });

  test('does not invent service coverage from a WaveGuard tier label', async () => {
    const result = await buildCustomerPricingResponse({
      db: null,
      propertyLookup: async () => ({ enriched: { homeSqFt: 2200 } }),
      prompt: 'I am interested in adding lawn care',
      customer: propertyCustomer({ waveguard_tier: 'Silver', monthly_rate: 110 }),
    });

    expect(result.currentServices).toEqual([]);
    expect(result.alreadyIncluded).not.toContain('Lawn Care');
    expect(result.options.length).toBeGreaterThan(0);
  });

  test('does not re-price a service present in authoritative recurring rows', async () => {
    const customer = propertyCustomer({ id: 'cust-existing', waveguard_tier: 'Silver' });
    const result = await buildCustomerPricingResponse({
      db: activePlanDb(customer.id, ['Quarterly Pest Control', 'Lawn Care'], 'Silver'),
      propertyLookup: async () => ({ enriched: { homeSqFt: 2200 } }),
      prompt: 'I am interested in adding lawn care',
      customer,
    });

    expect(result.currentServices).toEqual(expect.arrayContaining(['Pest Control', 'Lawn Care']));
    expect(result.alreadyIncluded).toContain('Lawn Care');
    expect(result.options).toEqual([]);
  });

  test('upgrade wording does not re-price a service the customer already has', async () => {
    // Owner ruling 2026-08-06: an existing service is never re-quoted from the
    // property profile — their live rate may predate a price change. Upgrade
    // wording used to bypass the already-included filter.
    const customer = propertyCustomer({ id: 'cust-upgrade', waveguard_tier: 'Silver' });
    const result = await buildCustomerPricingResponse({
      db: activePlanDb(customer.id, ['Quarterly Pest Control', 'Lawn Care'], 'Silver'),
      propertyLookup: async () => ({ enriched: { homeSqFt: 2200 } }),
      prompt: 'I want to upgrade my lawn care to something better',
      customer,
    });

    expect(result.alreadyIncluded).toContain('Lawn Care');
    expect(result.options.every(o => o.serviceKey !== 'lawn_care')).toBe(true);
    expect(result.message).toMatch(/not re-pricing/i);
  });

  test('a mixed request prices the new service and still flags the owned one', async () => {
    const customer = propertyCustomer({ id: 'cust-mixed', waveguard_tier: 'Silver' });
    const result = await buildCustomerPricingResponse({
      db: activePlanDb(customer.id, ['Quarterly Pest Control', 'Lawn Care'], 'Silver'),
      propertyLookup: async () => ({ enriched: { homeSqFt: 2200 } }),
      prompt: 'upgrade my lawn care and add mosquito control',
      customer,
    });

    expect(result.alreadyIncluded).toContain('Lawn Care');
    expect(result.options.every(o => o.serviceKey !== 'lawn_care')).toBe(true);
    // The owned half must survive in the reply even though the new half priced.
    expect(result.message).toMatch(/not re-pricing/i);
  });

  test('prices a requested service from the customer property profile', async () => {
    const result = await buildCustomerPricingResponse({
      db: null,
      propertyLookup: async () => ({ enriched: { homeSqFt: 2200 } }),
      prompt: 'I am interested in adding lawn care',
      customer: propertyCustomer({ id: 'cust-price' }),
    });

    expect(result.ok).toBe(true);
    expect(result.requestedServices).toContain('Lawn Care');
    expect(result.property.source).toBe('customer_profile_plus_property_lookup');
    expect(result.options.some(option => option.monthly > 0)).toBe(true);
  });

  test('palm injection pricing prompts for palm count instead of defaulting to one', async () => {
    const result = await buildCustomerPricingResponse({
      db: null,
      propertyLookup: async () => ({ enriched: { homeSqFt: 2200 } }),
      prompt: 'I am interested in palm injection',
      customer: propertyCustomer({ id: 'cust-palm' }),
    });

    expect(result).toMatchObject({
      ok: false,
      code: 'PROPERTY_DETAILS_NEEDED',
      message: 'Palm count is required for palm injection pricing.',
    });
  });

  test('uses lookup-provided stories when customer stories are missing', async () => {
    const result = await buildCustomerPricingResponse({
      db: null,
      prompt: 'I am interested in adding termite protection',
      propertyLookup: async () => ({
        enriched: { homeSqFt: 2400, lotSqFt: 7000, stories: 2 },
      }),
      customer: {
        id: 'cust-lookup',
        monthly_rate: 55,
        address_line1: '123 Gulf Dr',
        city: 'Sarasota',
        state: 'FL',
        zip: '34236',
      },
    });

    expect(result.ok).toBe(true);
    expect(result.property.source).toBe('property_lookup');
    expect(result.property.stories).toBe(2);
  });

  test('uses modeled baseline for add-on delta when billing differs', async () => {
    const result = await buildCustomerPricingResponse({
      db: null,
      propertyLookup: async () => ({ enriched: { homeSqFt: 2200 } }),
      prompt: 'I am interested in adding lawn care',
      customer: propertyCustomer({ id: 'cust-mismatch', monthly_rate: 500 }),
    });
    const option = result.options[0];

    expect(option.estimatedAdditionalMonthly).toBeGreaterThan(0);
    expect(option.estimatedPlanMonthly).toBeNull();
    expect(option.notes.some(note => note.includes('current billing differs'))).toBe(true);
  });

  test('partial lookup evidence merges seeded features FIELD-BY-FIELD (pre-push #3367 r11 P0)', async () => {
    // Low-graded imagery with a county-backed pool: only the record-backed
    // pool is adopted from the lookup, and every other feature field must
    // stay open to the accepted-estimate seed. The old all-or-nothing
    // featuresFromLookup flag discarded the whole seed whenever ANY lookup
    // feature was adopted, pricing a bare-property rate for a home whose
    // accepted estimate carried the modifiers.
    const lowTrustPoolLookup = async () => ({
      enriched: {
        homeSqFt: 2400, lotSqFt: 8000, stories: 1,
        pool: 'YES', poolSource: 'county', aiConfidence: 30,
      },
      propertyRecord: {},
    });
    const run = (features) => buildCustomerPricingResponse({
      db: null,
      propertyLookup: lowTrustPoolLookup,
      prompt: 'I am interested in adding pest control',
      customer: propertyCustomer({ id: 'cust-seed-merge' }),
      propertySeed: {
        homeSqFt: 2400, lotSqFt: 8000, stories: 1, storiesSource: 'lookup',
        ...(features ? { features } : {}),
      },
    });
    const withSeededCage = await run({ poolCage: true, poolCageSize: 'large' });
    const bareSeed = await run(null);
    expect(withSeededCage.options.length).toBeGreaterThan(0);
    expect(bareSeed.options.length).toBeGreaterThan(0);
    expect(withSeededCage.options[0].perVisit).toBeGreaterThan(bareSeed.options[0].perVisit);
  });

  test('a trusted lookup classification survives the seed even when it equals the default (PR r3 P1)', async () => {
    // 'single_family' is also the resolver default, so provenance must be
    // tracked explicitly: an adopted lookup single_family beats a stale
    // seeded 'condo'; only a silent lookup lets the seed fill the gap.
    const run = (lookupType) => buildCustomerPricingResponse({
      db: null,
      propertyLookup: async () => ({
        enriched: {
          homeSqFt: 2400, lotSqFt: 8000, stories: 1,
          ...(lookupType ? { propertyType: lookupType } : {}),
        },
        propertyRecord: {},
      }),
      prompt: 'I am interested in adding pest control',
      customer: propertyCustomer({ id: 'cust-type-prov', property_type: null }),
      propertySeed: { propertyType: 'condo' },
    });
    const trusted = await run('single_family');
    expect(trusted.property.propertyType).toBe('single_family');
    const silent = await run(null);
    expect(silent.property.propertyType).toBe('condo');
  });

  test('a SYNTHESIZED Single Family display default never blocks the seeded type (PR r7 P1)', async () => {
    // buildEnrichedProfile supplies 'Single Family' when neither record nor
    // vision classified the property; the _observed provenance bit is the
    // only way to tell it from an observation.
    const result = await buildCustomerPricingResponse({
      db: null,
      propertyLookup: async () => ({
        enriched: {
          homeSqFt: 2400, lotSqFt: 8000, stories: 1,
          propertyType: 'Single Family',
          _observed: { propertyType: false, shrubDensity: false, treeDensity: false, landscapeComplexity: false, irrigationVisible: false },
        },
        propertyRecord: {},
      }),
      prompt: 'I am interested in adding pest control',
      customer: propertyCustomer({ id: 'cust-type-synth', property_type: null }),
      propertySeed: { propertyType: 'condo' },
    });
    expect(result.property.propertyType).toBe('condo');
  });

  test('synthesized density defaults stay open for seeded features; observed ones do not (PR r7 P1)', async () => {
    // Trusted cache hit whose AI omitted the densities: the profile still
    // carries 'MODERATE', so provenance must come from _observed, not
    // presence — otherwise heavy seeded shrubs/trees from the accepted
    // estimate are discarded and a lower rate price-locks.
    const run = (observed, features) => buildCustomerPricingResponse({
      db: null,
      propertyLookup: async () => ({
        enriched: {
          homeSqFt: 2400, lotSqFt: 8000, stories: 1,
          shrubDensity: 'MODERATE', treeDensity: 'MODERATE',
          _observed: { propertyType: false, shrubDensity: observed, treeDensity: observed, landscapeComplexity: false, irrigationVisible: false },
        },
        propertyRecord: {},
      }),
      prompt: 'I am interested in adding tree and shrub care',
      customer: propertyCustomer({ id: 'cust-density-prov' }),
      propertySeed: {
        homeSqFt: 2400, lotSqFt: 8000, stories: 1, storiesSource: 'lookup',
        bedArea: 3000, bedAreaSource: 'explicit',
        ...(features ? { features } : {}),
      },
    });
    const synthesizedWithSeed = await run(false, { shrubs: 'heavy', trees: 'heavy' });
    const synthesizedBare = await run(false, null);
    const observedWithSeed = await run(true, { shrubs: 'heavy', trees: 'heavy' });
    const price = (r) => r.options?.[0]?.perVisit || null;
    expect(price(synthesizedBare)).toBeGreaterThan(0);
    // Synthesized defaults: the seeded heavy densities must move the price.
    expect(price(synthesizedWithSeed)).toBeGreaterThan(price(synthesizedBare));
    // Observed MODERATE: the seed must NOT override the observation.
    expect(price(observedWithSeed)).toBe(price(synthesizedBare));
  });

  test('synthesized pool/cage strings stay open for seeded features (PR r8 P1)', async () => {
    // Cached profiles synthesize pool 'NO' / poolCage 'UNKNOWN' /
    // poolCageSize 'NONE' / nearWater 'NONE' — truthy strings that are not
    // observations. A seeded cage from the accepted estimate must survive
    // them; an OBSERVED cage answer must still win.
    const run = (observed, features, poolCage = 'NO') => buildCustomerPricingResponse({
      db: null,
      propertyLookup: async () => ({
        enriched: {
          homeSqFt: 2400, lotSqFt: 8000, stories: 1,
          pool: 'NO', poolCage, poolCageSize: 'NONE', nearWater: 'NONE',
          _observed: {
            propertyType: false, shrubDensity: false, treeDensity: false,
            landscapeComplexity: false, irrigationVisible: false,
            pool: observed, poolCage: observed, poolCageSize: observed, nearWater: observed,
          },
        },
        propertyRecord: {},
      }),
      prompt: 'I am interested in adding pest control',
      customer: propertyCustomer({ id: 'cust-cage-prov' }),
      propertySeed: {
        homeSqFt: 2400, lotSqFt: 8000, stories: 1, storiesSource: 'lookup',
        ...(features ? { features } : {}),
      },
    });
    const synthesizedWithSeed = await run(false, { poolCage: true, poolCageSize: 'large' });
    const synthesizedBare = await run(false, null);
    const observedWithSeed = await run(true, { poolCage: true, poolCageSize: 'large' });
    const price = (r) => r.options?.[0]?.perVisit || null;
    expect(price(synthesizedBare)).toBeGreaterThan(0);
    expect(price(synthesizedWithSeed)).toBeGreaterThan(price(synthesizedBare));
    expect(price(observedWithSeed)).toBe(price(synthesizedBare));
  });

  test('a dimension the lookup REJECTED is not a gap the seed may fill (PR r14 P1)', async () => {
    // A fieldVerifyFlags entry means the lookup refused its own read and
    // said to verify that measurement first. Filling the hole from an older
    // accepted estimate would grade the new price solely on the seeded
    // number and publish it as exact, with the caveat stripped off.
    const run = ({ flags = [], seed }) => buildCustomerPricingResponse({
      db: null,
      propertyLookup: async () => ({
        // No homeSqFt/lotSqFt of its own: the profile columns are cleared
        // below, so the seed is the only other source.
        enriched: { stories: 1, fieldVerifyFlags: flags },
        propertyRecord: {},
      }),
      prompt: 'I am interested in adding pest control',
      customer: propertyCustomer({ id: 'cust-rejected', property_sqft: null, lot_sqft: null }),
      propertySeed: seed,
    });
    const seed = { homeSqFt: 2400, lotSqFt: 8000, stories: 1, storiesSource: 'lookup' };

    // Unflagged: the seed fills the gap and the offer prices.
    const filled = await run({ seed });
    expect(filled.property?.homeSqFt).toBe(2400);

    // Flagged square footage: the seed must NOT fill it.
    const rejected = await run({ flags: [{ field: 'squareFootage', priority: 'high' }], seed });
    expect(rejected.property?.homeSqFt).not.toBe(2400);

    // The global address flag rejects every dimension — the lookup may
    // describe a different premises entirely.
    const wrongPremises = await run({ flags: [{ field: 'address', priority: 'high' }], seed });
    expect(wrongPremises.property?.homeSqFt).not.toBe(2400);
    expect(wrongPremises.property?.lotSqFt).not.toBe(8000);

    // A flag on ONE dimension leaves the others fillable.
    const partial = await run({ flags: [{ field: 'squareFootage', priority: 'high' }], seed });
    expect(partial.property?.lotSqFt).toBe(8000);

  });

  test('a county-confirmed attached garage prices even with no seed (PR r16 P1)', async () => {
    // detectAttachedGarage reads the county record's garageType, so this is
    // assessor data, not an imagery guess — it must price at either vision
    // grade. Pest charges a real adjustment for it and the customers table
    // has no column to fall back on, so a cached lookup that knows about
    // the garage but never mapped it into the features would price BELOW
    // the true amount.
    const run = ({ garage, aiConfidence = 0.9, flags = [] }) => buildCustomerPricingResponse({
      db: null,
      propertyLookup: async () => ({
        enriched: {
          homeSqFt: 2100, lotSqFt: 8000, stories: 1,
          aiConfidence, fieldVerifyFlags: flags,
          ...(garage === undefined ? {} : { hasAttachedGarage: garage }),
        },
        propertyRecord: {},
      }),
      prompt: 'I am interested in adding pest control',
      customer: propertyCustomer({ id: 'cust-garage' }),
      // No seed at all — the lookup is the only evidence.
      propertySeed: null,
    });
    const price = (r) => r.options?.[0]?.perVisit;

    const withGarage = await run({ garage: true });
    const without = await run({ garage: false });
    expect(price(withGarage)).toBeGreaterThan(price(without));

    // County data survives a LOW vision grade, like the record-backed
    // pool/cage.
    const lowGrade = await run({ garage: true, aiConfidence: 0.1 });
    expect(price(lowGrade)).toBe(price(withGarage));

    // A wrong-premises flag adopts NOTHING from the lookup — the garage
    // included. With no home size left to price on, the request fails
    // closed rather than quoting: no option at all, which is a stronger
    // guarantee than "priced without the garage".
    const wrongPremises = await run({ garage: true, flags: [{ field: 'address', priority: 'high' }] });
    expect(price(wrongPremises)).toBeUndefined();

    // Absent field is absence of evidence, not a negative.
    expect(price(await run({ garage: undefined }))).toBe(price(without));
  });

  test('an observed-NEGATIVE garage outranks a stale seed (pre-push P0)', async () => {
    // The county recorded a garage and it is not attached. That is newer
    // evidence than any accepted estimate, so a seeded attachedGarage:true
    // must not restore the adjustment — marking only the POSITIVE
    // lookup-backed let exactly that happen. detectAttachedGarage also
    // returns false for "no garageType on file", so the negative counts
    // only when the record actually named a type.
    const run = ({ garageType, seedGarage }) => buildCustomerPricingResponse({
      db: null,
      propertyLookup: async () => ({
        enriched: {
          homeSqFt: 2100, lotSqFt: 8000, stories: 1, aiConfidence: 0.9,
          hasAttachedGarage: false, garageType,
        },
        propertyRecord: {},
      }),
      prompt: 'I am interested in adding pest control',
      customer: propertyCustomer({ id: 'cust-garage-neg' }),
      propertySeed: { homeSqFt: 2100, features: { attachedGarage: seedGarage } },
    });
    const price = (r) => r.options?.[0]?.perVisit;

    const baseline = await run({ garageType: 'DETACHED', seedGarage: false });
    // County says DETACHED → the seed's true may not restore the adjustment.
    expect(price(await run({ garageType: 'DETACHED', seedGarage: true }))).toBe(price(baseline));
    // No garageType on file → no observation, so the seed still fills.
    expect(price(await run({ garageType: '', seedGarage: true }))).toBeGreaterThan(price(baseline));
  });

  test('a wrong-premises lookup blocks EVERY seed field, not just dimensions (PR r18 P1)', async () => {
    // The global 'address' flag means the lookup may describe a different
    // parcel. Rejecting only the dimensions still let a customer whose
    // STORED sqft was sufficient get an exact price built on the older
    // estimate's modifiers, classification, and structural facts — for a
    // property we cannot prove is theirs.
    const { resolvePropertyContext } = require('../services/customer-pricing-ai')._private;
    const resolve = (flags) => resolvePropertyContext({
      // Stored dimensions are enough to price without the lookup.
      customer: propertyCustomer({ id: 'cust-premises', property_sqft: 2200, lot_sqft: 7000, property_type: null }),
      turfProfile: null,
      propertyLookup: async () => ({
        enriched: { homeSqFt: 2400, lotSqFt: 8000, stories: 1, aiConfidence: 0.9, fieldVerifyFlags: flags },
        propertyRecord: {},
      }),
      propertySeed: {
        homeSqFt: 2400, bedArea: 1200, stories: 2,
        propertyType: 'condo', yearBuilt: 1975, constructionMaterial: 'WOOD_FRAME',
        foundationType: 'CRAWLSPACE', roofType: 'TILE',
        features: { pool: true, poolCage: true, trees: 'heavy', attachedGarage: true },
      },
    });

    const clean = await resolve([]);
    expect(clean.propertyInput.features.pool).toBe(true);
    expect(clean.propertyInput.propertyType).toBe('condo');
    expect(clean.propertyInput.constructionMaterial).toBe('WOOD_FRAME');

    const wrongPremises = await resolve([{ field: 'address', priority: 'high' }]);
    expect(wrongPremises.propertyInput.features.pool).not.toBe(true);
    expect(wrongPremises.propertyInput.features.poolCage).not.toBe(true);
    expect(wrongPremises.propertyInput.features.attachedGarage).not.toBe(true);
    expect(wrongPremises.propertyInput.propertyType).not.toBe('condo');
    expect(wrongPremises.propertyInput.constructionMaterial).toBeNull();
    expect(wrongPremises.propertyInput.foundationType).toBeNull();
    expect(wrongPremises.propertyInput.roofType).toBeNull();
  });

  test('a FLAGGED property type is not restored by the seed (PR r18 P1)', async () => {
    // condo/townhome classification moves the price, so restoring the older
    // estimate's type publishes an exact amount on the value the lookup
    // says to confirm. A SILENT lookup stays a gap the seed may fill —
    // that is the r3 ruling and it must survive this guard.
    const { resolvePropertyContext } = require('../services/customer-pricing-ai')._private;
    const resolve = ({ lookupType, flags = [] }) => resolvePropertyContext({
      customer: propertyCustomer({ id: 'cust-type-flag', property_type: null }),
      turfProfile: null,
      propertyLookup: async () => ({
        enriched: {
          homeSqFt: 2400, lotSqFt: 8000, stories: 1, aiConfidence: 0.9,
          fieldVerifyFlags: flags,
          ...(lookupType ? { propertyType: lookupType } : {}),
        },
        propertyRecord: {},
      }),
      propertySeed: { propertyType: 'condo' },
    });

    // Silent lookup → the seed fills (unchanged r3 behavior).
    expect((await resolve({ lookupType: null })).propertyInput.propertyType).toBe('condo');
    // Carried but FLAGGED → refused, and the seed may not stand it back up.
    const flagged = await resolve({
      lookupType: 'townhome',
      flags: [{ field: 'propertyType', priority: 'high' }],
    });
    expect(flagged.propertyInput.propertyType).not.toBe('condo');
    expect(flagged.propertyInput.propertyType).not.toBe('townhome');
  });

  test('a REJECTED vision feature is not refilled from the seed (PR r17 P1)', async () => {
    // lookupFeaturesAreTrustworthy is exactly the flag/confidence gate for
    // vision features. When it refuses them the values are not adopted —
    // and the seed must not restore the older estimate's version, or the
    // offer publishes an exact price the current lookup says to verify.
    // Asserted on the resolved property INPUT: several of these modifiers
    // do not move a pest price at these dimensions, so a price assertion
    // could pass with the fix reverted.
    const { resolvePropertyContext } = require('../services/customer-pricing-ai')._private;
    const resolve = (flags) => resolvePropertyContext({
      customer: propertyCustomer({ id: 'cust-feat', property_sqft: null, lot_sqft: null }),
      turfProfile: null,
      propertyLookup: async () => ({
        enriched: { homeSqFt: 2100, lotSqFt: 8000, stories: 1, aiConfidence: 0.9, fieldVerifyFlags: flags },
        propertyRecord: {},
      }),
      propertySeed: {
        homeSqFt: 2100,
        features: { pool: true, poolCage: true, trees: 'heavy', shrubs: 'heavy' },
      },
    });

    // No flags: the seed's feature evidence fills as before.
    const clean = await resolve([]);
    expect(clean.propertyInput.features.pool).toBe(true);
    expect(clean.propertyInput.features.trees).toBe('heavy');

    // A pool/tree/landscape flag refuses the whole vision feature read, so
    // none of them may be restored from the seed.
    for (const field of ['pool', 'estimatedTreeCount', 'landscapeComplexity', 'shrubDensity']) {
      const flagged = await resolve([{ field, priority: 'high' }]);
      expect(flagged.propertyInput.features.pool).not.toBe(true);
      expect(flagged.propertyInput.features.poolCage).not.toBe(true);
      expect(flagged.propertyInput.features.trees).not.toBe('heavy');
    }
  });

  test('a REJECTED structural fact is not refilled from the seed (pre-push P0)', async () => {
    // structuralFactIsTrustworthy withholds a fact whose record evidence is
    // weak or conflicting. Restoring it from an older estimate hands the
    // engine exactly the input the lookup just refused.
    // Asserted on the resolved property INPUT, not the price: these facts
    // feed termite/WDO and rodent modifiers that do not move at these
    // dimensions, so a price assertion here would pass either way.
    const { resolvePropertyContext } = require('../services/customer-pricing-ai')._private;
    const resolve = (fieldEvidence) => resolvePropertyContext({
      customer: propertyCustomer({ id: 'cust-struct', property_sqft: null, lot_sqft: null }),
      turfProfile: null,
      propertyLookup: async () => ({
        enriched: { homeSqFt: 2100, lotSqFt: 8000, stories: 1, aiConfidence: 0.9 },
        propertyRecord: { constructionMaterial: 'CBS', foundationType: 'SLAB', _fieldEvidence: fieldEvidence },
      }),
      propertySeed: { homeSqFt: 2100, constructionMaterial: 'WOOD_FRAME', foundationType: 'CRAWLSPACE' },
    });

    // Trusted: the county fact wins and the seed never applies (fill-only).
    const trusted = await resolve({});
    expect(trusted.propertyInput.constructionMaterial).toBe('CBS');

    // Disputed: the fact is WITHHELD — and stays withheld. The seed's
    // WOOD_FRAME must not stand it back up.
    const disputed = await resolve({ constructionMaterial: { fieldVerify: true } });
    expect(disputed.propertyInput.constructionMaterial).toBeNull();
    // A fact that was NOT disputed still resolves normally in the same run.
    expect(disputed.propertyInput.foundationType).toBe('SLAB');

    // Each rejected fact is independent.
    const bothDisputed = await resolve({
      constructionMaterial: { fieldVerify: true },
      foundationType: { fieldVerify: true },
    });
    expect(bothDisputed.propertyInput.constructionMaterial).toBeNull();
    expect(bothDisputed.propertyInput.foundationType).toBeNull();
  });

  test('a flagged bed-area read keeps the seed out of the Tree & Shrub price (PR r15 P1)', async () => {
    // The response's property block does not surface bedArea, so the price
    // itself is the observable: a seeded bed area and the lot inference the
    // pricer falls back to do not agree.
    const run = (flags) => buildCustomerPricingResponse({
      db: null,
      propertyLookup: async () => ({ enriched: { stories: 1, fieldVerifyFlags: flags }, propertyRecord: {} }),
      prompt: 'I am interested in tree and shrub care',
      customer: propertyCustomer({ id: 'cust-bed', property_sqft: null, lot_sqft: null }),
      propertySeed: { homeSqFt: 2400, lotSqFt: 8000, stories: 1, storiesSource: 'lookup', bedArea: 1200 },
    });
    const price = (r) => r.options?.[0]?.perVisit;

    const seeded = await run([]);
    expect(price(seeded)).toBeGreaterThan(0);

    // Its OWN flag, and the turf/imagery flag it shares a picture with,
    // both reject the read — the seed may not stand in for it.
    for (const field of ['estimatedBedAreaSf', 'bed_area', 'estimatedTurfSf']) {
      const flagged = await run([{ field, priority: 'high' }]);
      expect(price(flagged)).not.toBe(price(seeded));
    }
  });

  test('a seeded homeSqFt is trusted for the T&S open-parcel basis only as far as the source estimate stamped it (Codex #6398 security r19)', async () => {
    // Lookup miss, no stored dimensions: the seed fills homeSqFt and lotSqFt.
    // A public-quote seed (stamped false) and an unstamped seed both park the
    // lot-inferred T&S line; a trusted stamp prices it, and the seeded
    // server-measured footprint (not the body homeSqFt) drives the bed.
    const run = (seed) => buildCustomerPricingResponse({
      db: null,
      propertyLookup: async () => null,
      prompt: 'I am interested in tree and shrub care',
      customer: propertyCustomer({ id: 'cust-seed-trust', property_sqft: null, lot_sqft: null }),
      propertySeed: { lotSqFt: 30000, stories: 1, storiesSource: 'lookup', ...seed },
    });
    const review = (r) => r.options?.[0]?.manualReview;
    const stampedFalse = await run({ homeSqFt: 12000, treeShrubFootprintTrusted: false });
    const unstamped = await run({ homeSqFt: 12000 });
    const trusted = await run({ homeSqFt: 12000, treeShrubFootprintTrusted: true, treeShrubFootprintSqFt: 2000 });
    const honest = await run({ homeSqFt: 2000, treeShrubFootprintTrusted: true, treeShrubFootprintSqFt: 2000 });
    expect(review(stampedFalse)).toBe(true);
    expect(review(unstamped)).toBe(true);
    expect(review(trusted)).toBe(false);
    expect(review(honest)).toBe(false);
    // The trusted footprint, not the inflated body size, is the basis: the
    // inflated-but-trusted quote prices the same bed as the honest one.
    expect(trusted.options?.[0]?.perVisit).toBe(honest.options?.[0]?.perVisit);
    expect(trusted.options?.[0]?.perVisit).toBeGreaterThan(0);
  });

  test("a lookup's footprintUnknown aggregate home size is an untrusted T&S footprint (Codex #6398 r20 P1)", async () => {
    // An association aggregate with an unknown story count: the lookup keeps
    // the summed living area but suppresses the footprint. Adopting the home
    // size must carry that suppression, or the engine rebuilds a one-story
    // footprint from the sum and the open-parcel bed shrinks with no review.
    const run = (footprintUnknown) => buildCustomerPricingResponse({
      db: null,
      propertyLookup: async () => ({
        enriched: { homeSqFt: 12000, lotSqFt: 30000, stories: 1, storiesSource: 'verified', ...(footprintUnknown ? { footprint: 0, footprintUnknown: true } : { footprint: 2000 }) },
        propertyRecord: {},
      }),
      prompt: 'I am interested in tree and shrub care',
      customer: propertyCustomer({ id: 'cust-agg', property_sqft: null, lot_sqft: null }),
      propertySeed: null,
    });
    const review = (r) => r.options?.[0]?.manualReview;
    expect(review(await run(true))).toBe(true);
    expect(review(await run(false))).toBe(false);
  });

  test("a lookup home size whose story count is absent, flagged, defaulted or estimated is an untrusted T&S footprint (Codex #6398 r23 P1)", async () => {
    // A 12,000 sf multi-story home on a 30,000 sf lot: with stories unknown
    // the engine would rebuild a 12,000 sf one-story footprint, shrink the
    // open-parcel bed and publish with no review reason.
    const run = (enrichedStories) => buildCustomerPricingResponse({
      db: null,
      propertyLookup: async () => ({
        enriched: { homeSqFt: 12000, lotSqFt: 30000, footprint: 2000, ...enrichedStories },
        propertyRecord: {},
      }),
      prompt: 'I am interested in tree and shrub care',
      customer: propertyCustomer({ id: 'cust-stories', property_sqft: null, lot_sqft: null }),
      propertySeed: null,
    });
    const review = (r) => r.options?.[0]?.manualReview;
    // Absent stories → resolver defaults to 1 → untrusted.
    expect(review(await run({}))).toBe(true);
    // Verify-flagged stories read is discarded → 'default' → untrusted.
    expect(review(await run({ stories: 2, fieldVerifyFlags: [{ field: 'stories', reason: 'conflicting evidence', priority: 'HIGH' }] }))).toBe(true);
    // The lookup itself defaulted the count → untrusted even though adopted.
    expect(review(await run({ stories: 1, storiesSource: 'default' }))).toBe(true);
    // A vouched count prices the lot-inferred bed as before.
    expect(review(await run({ stories: 2, storiesSource: 'verified' }))).toBe(false);
    expect(review(await run({ stories: 2 }))).toBe(false);
  });

  // The lookup answers `stories: 1, storiesSource: 'default'` when nobody knew the count (it fell back to 1), and
  // it raises no verify flag for that. Such a count is a gap, not a read: adopted, it was graded 'lookup', and the
  // story-sensitive prices (pest per-story minutes, termite bait perimeter) carried no stories_estimated marker.
  describe('a story count the lookup itself defaulted', () => {
    const run = (enrichedStories, extra = {}) => buildCustomerPricingResponse({
      db: null,
      propertyLookup: async () => ({ enriched: { homeSqFt: 2400, lotSqFt: 8000, ...enrichedStories }, propertyRecord: {} }),
      prompt: 'I am interested in adding pest control',
      customer: propertyCustomer({ id: 'cust-story-default', property_sqft: null, lot_sqft: null }),
      propertySeed: null,
      includeEngineContext: true,
      ...extra,
    });
    const pest = (result) => result.options.find((option) => option.id === 'pest-quarterly');
    const graded = (result) => {
      const { stories, storiesSource } = pest(result).engineContext.propertyInput;
      return { stories, storiesSource, review: pest(result).manualReview };
    };

    test('is not adopted: the price is marked for review, as for a home with no story count', async () => {
      expect(graded(await run({ stories: 1, storiesSource: 'default' }))).toEqual({ stories: 1, storiesSource: 'default', review: true });
      expect(graded(await run({}))).toEqual({ stories: 1, storiesSource: 'default', review: true });
    });

    test.each([
      ['no source on the lookup', { stories: 1 }],
      ['a public record', { stories: 1, storiesSource: 'ai' }],
      ['a permit', { stories: 2, storiesSource: 'permit' }],
      ['a staff correction', { stories: 2, storiesSource: 'verified' }],
    ])('a count with %s is adopted as before', async (_label, enrichedStories) => {
      expect(graded(await run(enrichedStories))).toEqual({ stories: enrichedStories.stories, storiesSource: 'lookup', review: false });
    });

    test("is a gap the accepted estimate's count may fill, with that estimate's own grade", async () => {
      const lookup = { stories: 1, storiesSource: 'default' };
      expect(graded(await run(lookup, { propertySeed: { stories: 2, storiesSource: 'lookup' } }))).toEqual({ stories: 2, storiesSource: 'lookup', review: false });
      expect(graded(await run(lookup, { propertySeed: { stories: 2 } }))).toEqual({ stories: 2, storiesSource: 'estimated', review: true });
    });
  });

  test('with no building footprint at all (lookup failed or carried none), a lot-inferred T&S line parks (Codex #6398 r24 P1)', async () => {
    // missingPropertyFor lets T&S price from the lot alone; a zero footprint
    // would infer beds from nearly the whole lot and publish unreviewed.
    const run = (propertyLookup) => buildCustomerPricingResponse({
      db: null,
      propertyLookup,
      prompt: 'I am interested in tree and shrub care',
      customer: propertyCustomer({ id: 'cust-nofoot', property_sqft: null, lot_sqft: 30000 }),
      propertySeed: null,
    });
    const review = (r) => r.options?.[0]?.manualReview;
    // A stub that returns nothing, never null: a null propertyLookup falls
    // back to the real performPropertyLookup (live geocode + county GIS),
    // which timed this test out in CI.
    expect(review(await run(async () => null))).toBe(true);
    expect(review(await run(async () => { throw new Error('lookup down'); }))).toBe(true);
    expect(review(await run(async () => ({ enriched: { lotSqFt: 30000, stories: 1, storiesSource: 'verified' }, propertyRecord: {} })))).toBe(true);
    // A vouched building prices as before.
    expect(review(await run(async () => ({ enriched: { homeSqFt: 2400, lotSqFt: 30000, footprint: 2400, stories: 1, storiesSource: 'verified' }, propertyRecord: {} })))).toBe(false);
  });

  test('an UNCERTAIN pool/cage read stays open for seeded features (PR r11 P1)', async () => {
    // The vision schema permits 'POSSIBLE' for pool and poolCage, and the
    // adoption rule maps only 'YES' to true. So an observed-but-undecided
    // read is NOT a backing: counting it as one blocked the accepted-
    // estimate seed for a field the lookup never decided, and a previously
    // priced cage silently became false — publishing an exact per-
    // application price BELOW the one real money was quoted on.
    const run = (poolCage, features) => buildCustomerPricingResponse({
      db: null,
      propertyLookup: async () => ({
        enriched: {
          homeSqFt: 2400, lotSqFt: 8000, stories: 1,
          pool: 'NO', poolCage, poolCageSize: 'NONE', nearWater: 'NONE',
          _observed: {
            propertyType: false, shrubDensity: false, treeDensity: false,
            landscapeComplexity: false, irrigationVisible: false,
            // Observed: the vision read DID supply the field — it just
            // didn't decide it.
            pool: true, poolCage: true, poolCageSize: true, nearWater: true,
          },
        },
        propertyRecord: {},
      }),
      prompt: 'I am interested in adding pest control',
      customer: propertyCustomer({ id: 'cust-cage-possible' }),
      propertySeed: {
        homeSqFt: 2400, lotSqFt: 8000, stories: 1, storiesSource: 'lookup',
        ...(features ? { features } : {}),
      },
    });
    const seed = { poolCage: true, poolCageSize: 'large' };
    const price = (r) => r.options?.[0]?.perVisit || null;
    const bare = await run('POSSIBLE', null);
    expect(price(bare)).toBeGreaterThan(0);
    // POSSIBLE (and any other undecided answer) leaves the seed free to fill.
    expect(price(await run('POSSIBLE', seed))).toBeGreaterThan(price(bare));
    expect(price(await run('UNKNOWN', seed))).toBeGreaterThan(price(bare));
    // A DECIDED negative still outranks the seed — r8's guarantee is intact.
    expect(price(await run('NO', seed))).toBe(price(bare));
  });
});

describe('count-based WaveGuard tier truth', () => {
  test('target-tier-only requests require the customer to choose actual services', async () => {
    const customer = propertyCustomer({ id: 'cust-tier', waveguard_tier: 'Gold' });
    const result = await buildCustomerPricingResponse({
      db: activePlanDb(customer.id, ['Pest Control', 'Lawn Care', 'Termite Bait Monitoring'], 'Gold'),
      propertyLookup: async () => ({ enriched: { homeSqFt: 2200 } }),
      prompt: 'Price WaveGuard Platinum',
      targetTier: 'Platinum',
      customer,
    });

    expect(result).toMatchObject({
      ok: false,
      code: 'SERVICES_REQUIRED_FOR_TIER',
      targetTier: 'Platinum',
      requiredServiceCount: 4,
      additionalServiceCount: 1,
      options: [],
    });
    expect(result.currentServices).toEqual(expect.arrayContaining([
      'Pest Control',
      'Lawn Care',
      'Termite Bait Monitoring',
    ]));
    expect(result.message).toMatch(/choose the 1 service/i);
  });

  test('a stored Gold label does not fabricate three current services', async () => {
    const result = await buildCustomerPricingResponse({
      db: null,
      propertyLookup: async () => ({ enriched: { homeSqFt: 2200 } }),
      prompt: 'Price WaveGuard Platinum',
      targetTier: 'Platinum',
      customer: propertyCustomer({ id: 'cust-no-rows', waveguard_tier: 'Gold' }),
    });

    expect(result.currentServices).toEqual([]);
    expect(result.additionalServiceCount).toBe(4);
    expect(result.options).toEqual([]);
  });

  test('reports an already-earned tier from any qualifying service combination', async () => {
    const customer = propertyCustomer({ id: 'cust-any-combo', waveguard_tier: 'Silver' });
    const result = await buildCustomerPricingResponse({
      db: activePlanDb(customer.id, ['Mosquito Control', 'Termite Bait Monitoring'], 'Silver'),
      propertyLookup: async () => ({ enriched: { homeSqFt: 2200 } }),
      prompt: 'Price WaveGuard Silver',
      targetTier: 'Silver',
      customer,
    });

    expect(result).toMatchObject({
      ok: false,
      code: 'TARGET_TIER_ALREADY_EARNED',
      requiredServiceCount: 2,
      additionalServiceCount: 0,
      options: [],
    });
    expect(result.currentServices).toEqual(expect.arrayContaining([
      'Mosquito Control',
      'Termite Bait Monitoring',
    ]));
  });
});

// Codex #3253 r2 regressions: the ownership guard's four escape hatches.
describe('never-re-price guard, r2 regressions', () => {
  test('owned-only request with no home sqft returns the not-re-pricing answer, not PROPERTY_DETAILS_NEEDED', async () => {
    const customer = propertyCustomer({
      id: 'cust-owned-nosqft',
      waveguard_tier: 'Silver',
      property_sqft: null,
      lot_sqft: null,
    });
    const result = await buildCustomerPricingResponse({
      db: activePlanDb(customer.id, ['Quarterly Pest Control', 'Lawn Care'], 'Silver'),
      propertyLookup: async () => ({ enriched: { homeSqFt: 2200 } }),
      prompt: 'I want to upgrade my lawn care',
      customer,
    });

    expect(result.code).not.toBe('PROPERTY_DETAILS_NEEDED');
    expect(result.ok).toBe(true);
    expect(result.alreadyIncluded).toContain('Lawn Care');
    expect(result.options).toEqual([]);
    expect(result.message).toMatch(/not re-pricing/i);
  });

  test('mixed request carries the owned half into every priced option requestDescription', async () => {
    const customer = propertyCustomer({ id: 'cust-mixed-desc', waveguard_tier: 'Silver' });
    const result = await buildCustomerPricingResponse({
      db: activePlanDb(customer.id, ['Quarterly Pest Control', 'Lawn Care'], 'Silver'),
      propertyLookup: async () => ({ enriched: { homeSqFt: 2200 } }),
      prompt: 'upgrade my lawn care and add mosquito control',
      customer,
    });

    expect(result.options.length).toBeGreaterThan(0);
    // Staff read the submitted option's requestDescription, not
    // result.message — the owned upgrade ask must reach them there.
    for (const option of result.options) {
      expect(option.requestDescription).toMatch(/Lawn Care/);
      expect(option.requestDescription).toMatch(/already active/i);
    }
  });

  test('recurring rodent monitoring blocks a fresh rodent quote even though it never qualifies for a tier', async () => {
    const customer = propertyCustomer({ id: 'cust-rodent', waveguard_tier: 'Bronze' });
    const result = await buildCustomerPricingResponse({
      db: activePlanDb(customer.id, ['Rodent Monitoring', 'Quarterly Pest Control'], 'Bronze'),
      propertyLookup: async () => ({ enriched: { homeSqFt: 2200 } }),
      prompt: 'Can you add rodent bait stations?',
      customer,
    });

    expect(result.alreadyIncluded).toContain('Rodent Bait Station');
    expect(result.options.every(o => o.serviceKey !== 'rodent_bait')).toBe(true);
  });

  test('a plan stamped at a secondary property does not suppress a quote at the primary', async () => {
    const customerId = 'cust-multiprop';
    const db = dbForTables({
      customers: [{
        id: customerId, active: true, waveguard_tier: 'Bronze', monthly_rate: 55,
      }],
      scheduled_services: [{
        id: 'svc-secondary',
        service_type: 'Lawn Care',
        scheduled_date: FUTURE_SCHEDULED_DATE,
        status: 'scheduled',
        is_recurring: true,
        service_address_line1: '200 Oak Ave',
      }],
    });
    // The shared mock's columnInfo omits the stamped-address columns; this
    // scenario is ABOUT them, so report them present.
    const baseDb = db;
    const dbWithStamps = (table) => {
      const q = baseDb(table);
      if (table === 'scheduled_services') {
        q.columnInfo = () => ({ is_recurring: {}, service_address_line1: {}, service_address_city: {}, service_address_zip: {} });
      }
      return q;
    };
    const result = await buildCustomerPricingResponse({
      db: dbWithStamps,
      propertyLookup: async () => ({ enriched: { homeSqFt: 2200 } }),
      prompt: 'I am interested in adding lawn care',
      customer: propertyCustomer({ id: customerId, address_line1: '100 Main St' }),
    });

    // Ownership scoped to the priced (primary) property: the Oak Ave plan
    // must not block Main St, and must not be claimed as "on this property."
    expect(result.alreadyIncluded).not.toContain('Lawn Care');
    expect(result.options.some(o => o.serviceKey === 'lawn_care')).toBe(true);
  });
});

// Pre-push P1 on the r2 batch: combined pest-and-rodent plans are
// pest-primary for qualification, but the rodent component is still owned.
describe('combined pest & rodent ownership', () => {
  test('a Pest & Rodent Control plan blocks a fresh rodent quote', async () => {
    const customer = propertyCustomer({ id: 'cust-pest-rodent', waveguard_tier: 'Bronze' });
    const result = await buildCustomerPricingResponse({
      db: activePlanDb(customer.id, ['Pest & Rodent Control'], 'Bronze'),
      propertyLookup: async () => ({ enriched: { homeSqFt: 2200 } }),
      prompt: 'Can you add rodent bait stations?',
      customer,
    });

    expect(result.alreadyIncluded).toContain('Rodent Bait Station');
    expect(result.options.every(o => o.serviceKey !== 'rodent_bait')).toBe(true);
    // The pest half still qualifies exactly as before.
    expect(result.currentServices).toContain('Pest Control');
  });
});

// Pre-push P1 #2: ownership classification must be catalog-authoritative for
// rodent identities — pinned at the classifier level (the end-to-end path is
// behind autoWaveguardTierEnroll).
describe('ownershipKeysForRow catalog authority', () => {
  const { ownershipKeysForRow } = require('../services/waveguard-existing-services');

  test('rodent catalog identity under a stale generic service_type owns rodent only', () => {
    expect(ownershipKeysForRow({
      service_type: 'Pest Control',
      service_key: 'rodent_monitoring',
      service_name: 'Rodent Monitoring',
    })).toEqual(['rodent_bait']);
  });

  test('recurring-foam catalog identity under a stale generic service_type owns termite_foam only', () => {
    // foam_recurring carries no termite token but IS an informative catalog
    // identity — a stale 'Pest Control' service_type must not add
    // pest_control (that would suppress a valid pest quote).
    expect(ownershipKeysForRow({
      service_type: 'Pest Control',
      service_key: 'foam_recurring',
      service_name: 'Recurring Foam Treatment',
    })).toEqual(['termite_foam']);
    expect(ownershipKeysForRow({
      service_type: 'Lawn Care',
      service_key: 'foam_recurring',
      service_name: 'Recurring Foam Treatment',
    })).toEqual(['termite_foam']);
  });

  test('explicit combined pest & rodent plan owns both', () => {
    expect(ownershipKeysForRow({ service_type: 'Pest & Rodent Control' }).sort())
      .toEqual(['pest_control', 'rodent_bait']);
    expect(ownershipKeysForRow({
      service_type: 'Pest Control',
      service_key: 'pest_rodent_quarterly',
      service_name: 'Pest & Rodent Control',
    }).sort()).toEqual(['pest_control', 'rodent_bait']);
  });

  test('plain rows keep legacy classification', () => {
    expect(ownershipKeysForRow({ service_type: 'Rodent Monitoring' })).toEqual(['rodent_bait']);
    expect(ownershipKeysForRow({ service_type: 'Quarterly Pest Control' })).toEqual(['pest_control']);
  });
});

// Pre-push P1 #3: recurring termite monitoring lacks the 'bait' token the
// qualifier requires — ownership must still see it.
describe('termite monitoring ownership', () => {
  const { ownershipKeysForRow } = require('../services/waveguard-existing-services');

  test('plain recurring termite monitoring row is owned termite', () => {
    expect(ownershipKeysForRow({ service_type: 'Termite Monitoring Service' }))
      .toEqual(['termite_bait']);
  });

  test('termite catalog identity under a stale generic service_type owns termite only', () => {
    expect(ownershipKeysForRow({
      service_type: 'Pest Control',
      service_key: 'termite_monitoring',
      service_name: 'Termite Monitoring Service',
    })).toEqual(['termite_bait']);
  });

  test('an owned termite monitoring plan blocks a fresh termite quote', async () => {
    const customer = propertyCustomer({ id: 'cust-termite', waveguard_tier: 'Bronze' });
    const result = await buildCustomerPricingResponse({
      db: activePlanDb(customer.id, ['Termite Monitoring Service'], 'Bronze'),
      propertyLookup: async () => ({ enriched: { homeSqFt: 2200 } }),
      prompt: 'How much is termite protection?',
      customer,
    });

    expect(result.options.every(o => o.serviceKey !== 'termite')).toBe(true);
  });
});

// Codex #3253 r3: commercial recurring rows are owned families; termite
// bonds are NOT bait monitoring.
describe('commercial ownership and termite bond distinction', () => {
  const { ownershipKeysForRow } = require('../services/waveguard-existing-services');

  test('commercial recurring rows map to owned residential families', () => {
    expect(ownershipKeysForRow({ service_type: 'Commercial Pest Control' })).toEqual(['pest_control']);
    expect(ownershipKeysForRow({ service_type: 'Commercial Turf Treatment Program' })).toEqual(['lawn_care']);
    expect(ownershipKeysForRow({ service_type: 'Commercial Tree & Shrub Care' })).toEqual(['tree_shrub']);
    expect(ownershipKeysForRow({ service_type: 'Commercial Mosquito Control' })).toEqual(['mosquito']);
    expect(ownershipKeysForRow({
      service_type: 'Commercial Termite Bait Monitoring',
    })).toEqual(['termite_bait']);
  });

  test('a recurring termite bond does not own bait monitoring', () => {
    expect(ownershipKeysForRow({
      service_type: 'Termite Bond',
      service_key: 'termite_bond_1yr',
      service_name: 'Termite Bond (1 Year)',
    })).toEqual([]);
  });

  test('a commercial pest plan blocks a fresh residential pest quote', async () => {
    const customer = propertyCustomer({ id: 'cust-commercial', waveguard_tier: null, monthly_rate: 189 });
    const result = await buildCustomerPricingResponse({
      db: activePlanDb(customer.id, ['Commercial Pest Control'], null),
      propertyLookup: async () => ({ enriched: { homeSqFt: 2200 } }),
      prompt: 'How much is pest control?',
      customer,
    });

    expect(result.options.every(o => o.serviceKey !== 'pest_control')).toBe(true);
  });

  test('a termite bond customer can still price bait monitoring', async () => {
    const customer = propertyCustomer({ id: 'cust-bond', waveguard_tier: 'Bronze' });
    const result = await buildCustomerPricingResponse({
      db: activePlanDb(customer.id, ['Termite Bond'], 'Bronze'),
      propertyLookup: async () => ({ enriched: { homeSqFt: 2200 } }),
      prompt: 'How much is termite bait monitoring?',
      customer,
    });

    expect(result.alreadyIncluded).toEqual([]);
    expect(result.options.some(o => o.serviceKey === 'termite')).toBe(true);
  });
});

// Pre-push P1 on the r3 batch: a recognized non-owning catalog product is an
// authoritative exclusion, never a fall-through to stale service_type text.
describe('bond catalog identity under stale bait service_type', () => {
  const { ownershipKeysForRow } = require('../services/waveguard-existing-services');

  test('termite bond catalog stays unowned despite a stale bait-monitoring service_type', () => {
    expect(ownershipKeysForRow({
      service_type: 'Termite Bait Monitoring',
      service_key: 'termite_bond_1yr',
      service_name: 'Termite Bond (1 Year)',
    })).toEqual([]);
  });
});

// Pre-push P1 on the r3 batch: ownership shares the qualifying loader's
// lifecycle evidence (gated) — callbacks / past phantoms / one-time booking
// sources are not live obligations and must not block quotes.
describe('ownership lifecycle evidence', () => {
  // Applied UNCONDITIONALLY (no gate): ownership is a new rule with no
  // legacy behavior to preserve.
  const loadOwnedGated = () => {
    const { loadOwnedRecurringServiceKeys } = require('../services/waveguard-existing-services');
    return loadOwnedRecurringServiceKeys;
  };
  // Relative, not hardcoded: the gated check is scheduled_date >= today (ET),
  // so a literal future date would start failing when the calendar passes it.
  const futureDate = new Date(Date.now() + 90 * 24 * 3600 * 1000).toISOString().slice(0, 10);

  test('a callback row is not ownership evidence; a live upcoming row is', async () => {
    const loadOwned = loadOwnedGated();
    const mk = (rows) => dbForTables({
      customers: [{ id: 'cust-gated', active: true, waveguard_tier: 'Bronze', monthly_rate: 55 }],
      scheduled_services: rows,
    });
    const callbackOnly = await loadOwned(mk([{
      id: 'svc-cb', service_type: 'Rodent Monitoring', scheduled_date: futureDate,
      status: 'scheduled', is_recurring: true, is_callback: true,
    }]), 'cust-gated');
    expect(callbackOnly).toEqual([]);

    const live = await loadOwned(mk([{
      id: 'svc-live', service_type: 'Rodent Monitoring', scheduled_date: futureDate,
      status: 'scheduled', is_recurring: true,
    }]), 'cust-gated');
    expect(live).toEqual(['rodent_bait']);
  });

  test('a past-only row is not ownership evidence', async () => {
    const loadOwned = loadOwnedGated();
    const owned = await loadOwned(dbForTables({
      customers: [{ id: 'cust-past', active: true, waveguard_tier: 'Bronze', monthly_rate: 55 }],
      scheduled_services: [{
        id: 'svc-past', service_type: 'Lawn Care', scheduled_date: '2025-01-01',
        status: 'scheduled', is_recurring: true,
      }],
    }), 'cust-past');
    expect(owned).toEqual([]);
  });

  // An included follow-up is the $0 second visit of a one-time job. No writer saves one with the recurring flag;
  // if a row ever carries both, it is still not a recurring service the customer owns, so its family is quoted.
  test('an included follow-up that carries the recurring flag is not ownership evidence, and its family is still quoted', async () => {
    const loadOwned = loadOwnedGated();
    const followUp = {
      id: 'svc-fu', service_type: 'Quarterly Pest Control', scheduled_date: futureDate,
      status: 'confirmed', is_recurring: true, followup_included: true,
    };
    const mk = (rows) => dbForTables({
      customers: [{ id: 'cust-fu', active: true, waveguard_tier: null, monthly_rate: null }],
      scheduled_services: rows,
    });
    expect(await loadOwned(mk([followUp]), 'cust-fu')).toEqual([]);
    expect(await loadOwned(mk([{ ...followUp, followup_included: false }]), 'cust-fu')).toEqual(['pest_control']);

    const quote = (rows) => buildCustomerPricingResponse({
      db: mk(rows),
      propertyLookup: async () => ({ enriched: { homeSqFt: 2200 } }),
      prompt: 'I am interested in adding pest control',
      customer: propertyCustomer({ id: 'cust-fu', waveguard_tier: null, monthly_rate: null }),
    });
    const quoted = await quote([followUp]);
    expect(quoted.alreadyIncluded).toEqual([]);
    expect(quoted.options.some((option) => option.serviceKey === 'pest_control')).toBe(true);
    const owned = await quote([{ ...followUp, followup_included: false }]);
    expect(owned.alreadyIncluded).toContain('Pest Control');
    expect(owned.options).toEqual([]);
  });
});

// Codex #3253 r4: rodent ownership = bait-monitoring products only; owned-only
// requests must not trigger the external property lookup.
describe('r4 regressions', () => {
  const { ownershipKeysForRow } = require('../services/waveguard-existing-services');

  test('rodent trapping / exclusion / one-time specialties are not bait-monitoring ownership', () => {
    expect(ownershipKeysForRow({
      service_type: 'Rodent Trapping', service_key: 'rodent_trapping', service_name: 'Rodent Trapping',
    })).toEqual([]);
    expect(ownershipKeysForRow({
      service_type: 'Rodent Exclusion', service_key: 'rodent_exclusion', service_name: 'Rodent Exclusion',
    })).toEqual([]);
    expect(ownershipKeysForRow({
      service_type: 'Rodent Pest Control', service_key: 'rodent_general_one_time', service_name: 'Rodent Pest Control',
    })).toEqual([]);
    // The bait-monitoring product and the combined plan still count.
    expect(ownershipKeysForRow({ service_type: 'Rodent Monitoring' })).toEqual(['rodent_bait']);
    expect(ownershipKeysForRow({ service_type: 'Pest & Rodent Control' }).sort())
      .toEqual(['pest_control', 'rodent_bait']);
  });

  test('an owned-only request never invokes the property lookup', async () => {
    const lookupSpy = jest.fn(async () => ({ enriched: { homeSqFt: 2400 } }));
    const customer = propertyCustomer({
      id: 'cust-owned-nolookup',
      waveguard_tier: 'Silver',
      property_sqft: null,
      lot_sqft: null,
      address_line1: '123 Gulf Dr',
      city: 'Sarasota',
      state: 'FL',
      zip: '34236',
    });
    const result = await buildCustomerPricingResponse({
      db: activePlanDb(customer.id, ['Quarterly Pest Control', 'Lawn Care'], 'Silver'),
      propertyLookup: lookupSpy,
      prompt: 'I want to upgrade my lawn care',
      customer,
    });

    expect(result.ok).toBe(true);
    expect(result.alreadyIncluded).toContain('Lawn Care');
    expect(result.options).toEqual([]);
    expect(lookupSpy).not.toHaveBeenCalled();
  });
});

// Codex #3253 r4 P1 follow-on: unknown ownership FAILS CLOSED — no prices.
describe('ownership lookup failure fails closed', () => {
  test('a failed catalog join withholds pricing entirely', async () => {
    const base = activePlanDb('cust-failclosed', ['Quarterly Pest Control'], 'Bronze');
    const db = (table) => {
      const q = base(table);
      if (table === 'scheduled_services as s') {
        q.select = () => { throw new Error('join exploded'); };
      }
      return q;
    };
    const result = await buildCustomerPricingResponse({
      db,
      propertyLookup: async () => ({ enriched: { homeSqFt: 2200 } }),
      prompt: 'I am interested in adding lawn care',
      customer: propertyCustomer({ id: 'cust-failclosed' }),
    });

    expect(result.ok).toBe(false);
    expect(result.code).toBe('PRICING_UNAVAILABLE');
    expect(result.options).toEqual([]);
  });
});

// Pre-push P1 on the r4 batch: an INFORMATIVE catalog identity is
// authoritative even when it owns nothing — no fall-through to stale text.
describe('non-owning catalog identities under stale service_type', () => {
  const { ownershipKeysForRow } = require('../services/waveguard-existing-services');

  test('rodent trapping catalog under stale Pest Control owns nothing', () => {
    expect(ownershipKeysForRow({
      service_type: 'Pest Control', service_key: 'rodent_trapping', service_name: 'Rodent Trapping',
    })).toEqual([]);
  });

  test('palm catalog under stale Tree & Shrub owns nothing', () => {
    expect(ownershipKeysForRow({
      service_type: 'Tree & Shrub Care', service_key: 'palm_injection', service_name: 'Palm Tree Injections',
    })).toEqual([]);
  });

  test('an uninformative catalog still defers to service_type', () => {
    expect(ownershipKeysForRow({
      service_type: 'Lawn Care', service_key: 'premium_home_plan', service_name: 'Premium Home Plan',
    })).toEqual(['lawn_care']);
  });
});

// Codex #3253 r5: key-shaped service_type values must classify; tier
// queries bypass the ownership fail-closed gate.
describe('r5 regressions', () => {
  const { ownershipKeysForRow } = require('../services/waveguard-existing-services');

  test('key-shaped service_type values classify for ownership', () => {
    expect(ownershipKeysForRow({ service_type: 'rodent_bait' })).toEqual(['rodent_bait']);
    expect(ownershipKeysForRow({ service_type: 'rodent_monitoring' })).toEqual(['rodent_bait']);
    expect(ownershipKeysForRow({ service_type: 'pest_rodent_quarterly' }).sort())
      .toEqual(['pest_control', 'rodent_bait']);
    expect(ownershipKeysForRow({ service_type: 'termite_bond_1yr' })).toEqual([]);
  });

  test('a target-tier query is answered despite an ownership lookup failure', async () => {
    const base = activePlanDb('cust-tier-fc', ['Mosquito Control', 'Termite Bait Monitoring'], 'Silver');
    const db = (table) => {
      const q = base(table);
      if (table === 'scheduled_services as s') {
        q.select = () => { throw new Error('join exploded'); };
      }
      return q;
    };
    const result = await buildCustomerPricingResponse({
      db,
      propertyLookup: async () => ({ enriched: { homeSqFt: 2200 } }),
      prompt: 'Price WaveGuard Silver',
      targetTier: 'Silver',
      customer: propertyCustomer({ id: 'cust-tier-fc', waveguard_tier: 'Silver' }),
    });

    expect(result.code).toBe('TARGET_TIER_ALREADY_EARNED');
    expect(result.code).not.toBe('PRICING_UNAVAILABLE');
  });
});

// Codex #3253 r7: a visit still en_route/on_site across ET midnight is the
// customer's plan (same precedent as billed-plan logic, #3241 r5) — the
// ownership date cutoff must not drop it.
describe('live in-progress rows survive the ownership date cutoff', () => {
  const { loadOwnedRecurringServiceKeys } = require('../services/waveguard-existing-services');
  const mk = (rows) => dbForTables({
    customers: [{ id: 'cust-live', active: true, waveguard_tier: 'Bronze', monthly_rate: 55 }],
    scheduled_services: rows,
  });

  test('a past-dated on_site row is still owned; a past-dated scheduled row is not', async () => {
    const onSite = await loadOwnedRecurringServiceKeys(mk([{
      id: 'svc-onsite', service_type: 'Lawn Care', scheduled_date: '2025-01-01',
      status: 'on_site', is_recurring: true,
    }]), 'cust-live');
    expect(onSite).toEqual(['lawn_care']);

    const stale = await loadOwnedRecurringServiceKeys(mk([{
      id: 'svc-stale', service_type: 'Lawn Care', scheduled_date: '2025-01-01',
      status: 'scheduled', is_recurring: true,
    }]), 'cust-live');
    expect(stale).toEqual([]);
  });

  test('a live in-progress callback still never counts', async () => {
    const owned = await loadOwnedRecurringServiceKeys(mk([{
      id: 'svc-live-cb', service_type: 'Lawn Care', scheduled_date: '2025-01-01',
      status: 'en_route', is_recurring: true, is_callback: true,
    }]), 'cust-live');
    expect(owned).toEqual([]);
  });
});

describe('property context reads only columns the customers table actually has', () => {
  // Verified against the live schema 2026-08-09: customers carries bed_sqft,
  // canopy_type, lot_sqft, palm_count, property_sqft, property_type — and
  // NONE of home_sqft / stories / pool / pool_cage / shrub_density /
  // tree_density / landscape_complexity / tree_count / year_built /
  // construction_material / foundation_type / roof_type. Those reads used to
  // resolve undefined and silently take the moderate/false/0 defaults.
  const customerWithBasics = {
    id: 'cust-features',
    monthly_rate: 55,
    address_line1: '123 Gulf Dr',
    city: 'Sarasota',
    state: 'FL',
    zip: '34236',
    property_sqft: 2200,
    lot_sqft: 9000,
  };

  test('a fully-populated profile STILL gets a lookup — bed/palm values are not evidence of pools or density', async () => {
    // Regression for the half-gate: bed_sqft + palm_count present would have
    // skipped the lookup, leaving pool/cage/complexity/treeCount hardcoded.
    let lookedUp = false;
    const { _private } = require('../services/customer-pricing-ai');
    const ctx = await _private.resolvePropertyContext({
      customer: { ...customerWithBasics, bed_sqft: 1800, palm_count: 6 },
      turfProfile: null,
      propertyLookup: async () => {
        lookedUp = true;
        return { enriched: { pool: 'YES', poolCage: 'YES', shrubDensity: 'HEAVY', estimatedTreeCount: 12, treeCountConfidence: 85 } };
      },
    });
    expect(lookedUp).toBe(true);
    expect(ctx.propertyInput.features.pool).toBe(true);
    expect(ctx.propertyInput.features.poolCage).toBe(true);
    expect(ctx.propertyInput.features.shrubs).toBe('heavy');
    expect(ctx.propertyInput.features.treeCount).toBe(12);
    // Stored values still win over the lookup for the fields the profile has.
    expect(ctx.propertyInput.bedArea).toBe(1800);
    expect(ctx.propertyInput.bedAreaSource).toBe('explicit');
  });

  test('a customer with home+lot still gets a lookup, so features are observed not defaulted', async () => {
    let lookedUp = false;
    const result = await buildCustomerPricingResponse({
      db: null,
      prompt: 'I am interested in adding tree and shrub care',
      propertyLookup: async () => {
        lookedUp = true;
        return {
          enriched: {
            homeSqFt: 2200, lotSqFt: 9000,
            pool: 'YES', poolCage: 'YES',
            shrubDensity: 'HEAVY', treeDensity: 'HEAVY',
            estimatedTreeCount: 12, estimatedBedAreaSf: 2600, estimatedPalmCount: 8,
          },
        };
      },
      customer: customerWithBasics,
    });
    // The old gate was (!homeSqFt || !lotSqFt): this customer would never
    // have been looked up, and would have priced pool-less/moderate/zero-tree.
    expect(lookedUp).toBe(true);
    expect(result.ok).toBe(true);
  });

  test('a lookup-derived bed area is labelled ESTIMATED, never explicit', async () => {
    const { _private } = require('../services/customer-pricing-ai');
    const resolve = _private?.resolvePropertyContext;
    if (!resolve) return;
    const fromLookup = await resolve({
      customer: customerWithBasics,
      turfProfile: null,
      propertyLookup: async () => ({ enriched: { estimatedBedAreaSf: 2600, bedAreaConfidence: 88, aiConfidence: 88 } }),
    });
    expect(fromLookup.propertyInput.bedArea).toBe(2600);
    // Provenance drives money: the T&S density factor applies to measured
    // sources only, so an AI-derived area must not claim to be measured.
    expect(fromLookup.propertyInput.bedAreaSource).toBe('estimated');

    const fromProfile = await resolve({
      customer: { ...customerWithBasics, bed_sqft: 1800, palm_count: 4 },
      turfProfile: null,
      propertyLookup: async () => ({ enriched: { estimatedBedAreaSf: 2600, bedAreaConfidence: 88, aiConfidence: 88 } }),
    });
    expect(fromProfile.propertyInput.bedArea).toBe(1800);
    expect(fromProfile.propertyInput.bedAreaSource).toBe('explicit');
  });
});

describe('AI palm estimates never auto-price palm injection (customer-facing route)', () => {
  test('a lookup palm estimate does not satisfy the measured-count requirement', async () => {
    const result = await buildCustomerPricingResponse({
      db: null,
      prompt: 'I want palm injections',
      propertyLookup: async () => ({
        enriched: { homeSqFt: 2200, lotSqFt: 9000, estimatedPalmCount: 14 },
      }),
      customer: {
        id: 'cust-palm-est',
        monthly_rate: 55,
        address_line1: '123 Gulf Dr',
        city: 'Sarasota',
        state: 'FL',
        zip: '34236',
        property_sqft: 2200,
        lot_sqft: 9000,
      },
    });
    // An AI count is not a measurement — the customer is asked, not quoted.
    expect(result).toMatchObject({
      ok: false,
      code: 'PROPERTY_DETAILS_NEEDED',
      message: 'Palm count is required for palm injection pricing.',
    });
  });
});

describe('lookup confidence gates every vision-derived price modifier', () => {
  const { _private } = require('../services/customer-pricing-ai');
  const customer = {
    id: 'cust-conf', monthly_rate: 55, property_sqft: 2200, lot_sqft: 9000,
    address_line1: '123 Gulf Dr', city: 'Sarasota', state: 'FL', zip: '34236',
  };
  const enriched = (extra) => ({
    homeSqFt: 2200, pool: 'YES', poolCage: 'YES', shrubDensity: 'HEAVY',
    estimatedTreeCount: 12, treeCountConfidence: 88, estimatedBedAreaSf: 2600, yearBuilt: 1998, ...extra,
  });

  test('a confident read feeds pool/cage/density/trees and the bed area', async () => {
    const ctx = await _private.resolvePropertyContext({
      customer,
      turfProfile: null,
      // bedAreaConfidence: the field-level stamp is required for the bed
      // area specifically — the blended average alone no longer prices it.
      propertyLookup: async () => ({ enriched: enriched({ aiConfidence: 88, bedAreaConfidence: 88 }) }),
    });
    expect(ctx.propertyInput.features.pool).toBe(true);
    expect(ctx.propertyInput.features.poolCage).toBe(true);
    expect(ctx.propertyInput.features.shrubs).toBe('heavy');
    expect(ctx.propertyInput.features.treeCount).toBe(12);
    expect(ctx.propertyInput.bedArea).toBe(2600);
  });

  test('a LOW-confidence read moves nothing — features stay at their defaults', async () => {
    const ctx = await _private.resolvePropertyContext({
      customer, turfProfile: null, propertyLookup: async () => ({ enriched: enriched({ aiConfidence: 38 }) }),
    });
    expect(ctx.propertyInput.features.pool).toBe(false);
    expect(ctx.propertyInput.features.poolCage).toBe(false);
    expect(ctx.propertyInput.features.shrubs).toBe('moderate');
    // Absent, not 0: priceTreeShrub treats any supplied count (incl. 0) as
    // explicit and would price zero per-tree labor with no review warning.
    expect(ctx.propertyInput.features.treeCount).toBeUndefined();
    expect(ctx.propertyInput.bedArea).toBeUndefined();
    // County-sourced facts are not vision reads and still apply.
    expect(ctx.propertyInput.yearBuilt).toBe(1998);
  });

  test('a field-verify flag on the imagery disqualifies the features too', async () => {
    const ctx = await _private.resolvePropertyContext({
      customer,
      turfProfile: null,
      propertyLookup: async () => ({
        enriched: enriched({ aiConfidence: 95, fieldVerifyFlags: [{ field: 'estimatedTurfSf', reason: 'stale imagery', priority: 'HIGH' }] }),
      }),
    });
    expect(ctx.propertyInput.features.pool).toBe(false);
    expect(ctx.propertyInput.bedArea).toBeUndefined();
  });
});

describe('lookup trust: global flags, record-backed pools, bed-area-only T&S', () => {
  const { _private } = require('../services/customer-pricing-ai');
  const customer = {
    id: 'cust-trust', monthly_rate: 55, lot_sqft: 9000,
    address_line1: '123 Gulf Dr', city: 'Sarasota', state: 'FL', zip: '34236',
  };

  test("an 'address' flag adopts NOTHING from the lookup — a wrong-premise quote is never produced", async () => {
    const ctx = await _private.resolvePropertyContext({
      customer, turfProfile: null,
      propertyLookup: async () => ({
        enriched: {
          homeSqFt: 4200, stories: 3, pool: 'YES', poolSource: 'county',
          estimatedBedAreaSf: 5000, aiConfidence: 95,
          fieldVerifyFlags: [{ field: 'address', reason: 'snapped premise', priority: 'HIGH' }],
        },
      }),
    });
    // Not the neighbour's 4,200 sqft home, pool, or bed area.
    expect(ctx.propertyInput.homeSqFt).toBeNull();
    expect(ctx.propertyInput.features.pool).toBe(false);
    expect(ctx.propertyInput.bedArea).toBeUndefined();
    expect(ctx.hasHomeSqFt).toBe(false); // fails closed → PROPERTY_DETAILS_NEEDED
  });

  test('a county-confirmed pool/cage survives a low AI grade (assessor data, not an imagery guess)', async () => {
    const ctx = await _private.resolvePropertyContext({
      customer, turfProfile: null,
      propertyLookup: async () => ({
        enriched: {
          homeSqFt: 2200, aiConfidence: 35,
          pool: 'YES', poolSource: 'county', poolCageSqft: 900, poolCageSize: 'LARGE',
          shrubDensity: 'HEAVY', estimatedTreeCount: 12,
        },
      }),
    });
    expect(ctx.propertyInput.features.pool).toBe(true);
    expect(ctx.propertyInput.features.poolCage).toBe(true);
    expect(ctx.propertyInput.features.poolCageSize).toBe('large');
    // Vision-only reads stay gated at that confidence.
    expect(ctx.propertyInput.features.shrubs).toBe('moderate');
    expect(ctx.propertyInput.features.treeCount).toBeUndefined();
  });

  test('a vision-only pool stays gated at low confidence', async () => {
    const ctx = await _private.resolvePropertyContext({
      customer, turfProfile: null,
      propertyLookup: async () => ({ enriched: { homeSqFt: 2200, aiConfidence: 35, pool: 'YES', poolSource: 'vision' } }),
    });
    expect(ctx.propertyInput.features.pool).toBe(false);
  });

  test('a stored bed area alone is enough to price Tree & Shrub', async () => {
    const result = await buildCustomerPricingResponse({
      db: null,
      prompt: 'I am interested in adding tree and shrub care',
      propertyLookup: async () => ({ enriched: { homeSqFt: 2200 } }),
      customer: {
        id: 'cust-bedonly', monthly_rate: 55, bed_sqft: 2400,
        address_line1: '123 Gulf Dr', city: 'Sarasota', state: 'FL', zip: '34236',
      },
    });
    // No lot_sqft and no lawn area, but priceTreeShrub prices from bedArea.
    expect(result.ok).toBe(true);
    expect(result.options.some((o) => o.serviceKey === 'tree_shrub')).toBe(true);
  });
});

describe("structural facts: 'UNKNOWN' record values do not suppress trusted ones", () => {
  const { _private } = require('../services/customer-pricing-ai');
  const customer = {
    id: 'cust-facts', monthly_rate: 55, lot_sqft: 9000,
    address_line1: '123 Gulf Dr', city: 'Sarasota', state: 'FL', zip: '34236',
  };

  test('a high-confidence enriched fact wins over an UNKNOWN record field', async () => {
    const ctx = await _private.resolvePropertyContext({
      customer, turfProfile: null,
      propertyLookup: async () => ({
        enriched: { homeSqFt: 2200, aiConfidence: 90, constructionMaterial: 'WOOD_FRAME', foundationType: 'CRAWLSPACE', roofType: 'TILE' },
        propertyRecord: { constructionMaterial: 'UNKNOWN', foundationType: 'UNKNOWN', roofType: 'UNKNOWN' },
      }),
    });
    // These drive the wood-frame multiplier, the raised-foundation
    // adjustment and the tile-roof rodent adjustment.
    expect(ctx.propertyInput.constructionMaterial).toBe('WOOD_FRAME');
    expect(ctx.propertyInput.foundationType).toBe('CRAWLSPACE');
    expect(ctx.propertyInput.roofType).toBe('TILE');
  });

  test('a real record value still beats the enriched one, and low confidence drops the enriched', async () => {
    const withRecord = await _private.resolvePropertyContext({
      customer, turfProfile: null,
      propertyLookup: async () => ({
        enriched: { homeSqFt: 2200, aiConfidence: 90, constructionMaterial: 'WOOD_FRAME' },
        propertyRecord: { constructionMaterial: 'CONCRETE_BLOCK' },
      }),
    });
    expect(withRecord.propertyInput.constructionMaterial).toBe('CONCRETE_BLOCK');

    const lowConfidence = await _private.resolvePropertyContext({
      customer, turfProfile: null,
      propertyLookup: async () => ({
        enriched: { homeSqFt: 2200, aiConfidence: 30, constructionMaterial: 'WOOD_FRAME' },
        propertyRecord: { constructionMaterial: 'UNKNOWN' },
      }),
    });
    expect(lowConfidence.propertyInput.constructionMaterial).toBeNull();
  });
});

describe('outdoor measurement sufficiency is per service, not one shared test', () => {
  const { _private } = require('../services/customer-pricing-ai');
  const ctx = (over) => ({ hasHomeSqFt: true, hasLotSqFt: false, hasLawnSqFt: false, hasBedArea: false, palmCount: 0, ...over });
  const missing = _private.missingPropertyFor || null;

  test('mosquito needs the LOT — a lawn area alone would only buy its zero-area fallback', () => {
    if (!missing) return;
    expect(missing(['mosquito'], ctx({ hasLawnSqFt: true }))).toBe('outdoor_sqft');
    expect(missing(['mosquito'], ctx({ hasLotSqFt: true }))).toBeNull();
  });

  test('tree & shrub takes a bed area OR a lot it can infer one from', () => {
    if (!missing) return;
    expect(missing(['tree_shrub'], ctx({ hasBedArea: true }))).toBeNull();
    expect(missing(['tree_shrub'], ctx({ hasLotSqFt: true }))).toBeNull();
    expect(missing(['tree_shrub'], ctx({ hasLawnSqFt: true }))).toBe('outdoor_sqft');
  });

  test('lawn takes turf OR lot', () => {
    if (!missing) return;
    expect(missing(['lawn_care'], ctx({ hasLawnSqFt: true }))).toBeNull();
    expect(missing(['lawn_care'], ctx({ hasLotSqFt: true }))).toBeNull();
    expect(missing(['lawn_care'], ctx({ hasBedArea: true }))).toBe('outdoor_sqft');
  });

  test('a mixed request blocks when ANY requested service lacks its own area', () => {
    if (!missing) return;
    // T&S is satisfied by the bed area; mosquito still needs a lot.
    expect(missing(['tree_shrub', 'mosquito'], ctx({ hasBedArea: true }))).toBe('outdoor_sqft');
    expect(missing(['tree_shrub', 'mosquito'], ctx({ hasBedArea: true, hasLotSqFt: true }))).toBeNull();
  });
});

describe('an explicit zero turf measurement is preserved, never backfilled', () => {
  const { _private } = require('../services/customer-pricing-ai');
  const resolve = _private?.resolvePropertyContext;
  const missing = _private?.missingPropertyFor || null;
  const customer = {
    id: 'cust-zero-lawn',
    address_line1: '9 Xeriscape Ct',
    city: 'Venice',
    state: 'FL',
    zip: '34285',
    property_sqft: 2200, // stale mirror from before the turf profile existed
    lot_sqft: 9000,
  };

  test('profile lawn_sqft 0 beats the stale customer.property_sqft mirror AND the satellite turf estimate', async () => {
    if (!resolve) return;
    const ctx = await resolve({
      customer,
      turfProfile: { lawn_sqft: 0 },
      propertyLookup: async () => ({ enriched: { estimatedTurfSf: 3400, aiConfidence: 90 } }),
    });
    // The zero is a measurement — the pricing engine preserves >= 0 — so
    // neither the mirrored 2200 nor the lookup's 3400 may resurrect a lawn.
    expect(ctx.propertyInput.lawnSqFt).toBe(0);
    expect(ctx.hasLawnSqFt).toBe(false);
    expect(ctx.lawnKnownZero).toBe(true);
  });

  test('a SILENT profile (null/absent) still falls back to customer.property_sqft', async () => {
    if (!resolve) return;
    const fromNull = await resolve({
      customer,
      turfProfile: { lawn_sqft: null },
      propertyLookup: null,
    });
    expect(fromNull.propertyInput.lawnSqFt).toBe(2200);
    expect(fromNull.lawnKnownZero).toBe(false);
    const fromMissingProfile = await resolve({ customer, turfProfile: null, propertyLookup: null });
    expect(fromMissingProfile.propertyInput.lawnSqFt).toBe(2200);
  });

  test('a measured-zero lawn blocks the lot stand-in for lawn quotes — ask, do not infer turf', () => {
    if (!missing) return;
    const ctx = { hasHomeSqFt: true, hasLotSqFt: true, hasLawnSqFt: false, hasBedArea: false, palmCount: 0 };
    expect(missing(['lawn_care'], { ...ctx, lawnKnownZero: true })).toBe('outdoor_sqft');
    expect(missing(['one_time_lawn'], { ...ctx, lawnKnownZero: true })).toBe('outdoor_sqft');
    // Unmeasured lawn keeps the lot inference; other lot-based services are untouched.
    expect(missing(['lawn_care'], { ...ctx, lawnKnownZero: false })).toBeNull();
    expect(missing(['mosquito'], { ...ctx, lawnKnownZero: true })).toBeNull();
  });
});

describe('a verify-flagged satellite property type never moves a customer quote', () => {
  const { _private } = require('../services/customer-pricing-ai');
  const resolve = _private?.resolvePropertyContext;
  const customer = {
    id: 'cust-type-flag',
    address_line1: '4 Rowhouse Ln',
    city: 'Sarasota',
    state: 'FL',
    zip: '34236',
    property_type: 'single_family',
    lot_sqft: 6000,
  };

  test('a propertyType carrying its field-verify flag is ignored — the saved type stands', async () => {
    if (!resolve) return;
    const ctx = await resolve({
      customer,
      turfProfile: null,
      propertyLookup: async () => ({
        enriched: {
          propertyType: 'townhome',
          aiConfidence: 85,
          // property-lookup-v2's flag copy: confirm townhome vs
          // single-family before pricing.
          fieldVerifyFlags: [{ field: 'propertyType', reason: 'Satellite imagery suggests townhome — confirm before pricing', priority: 'MEDIUM' }],
        },
      }),
    });
    expect(ctx.propertyInput.propertyType).toBe('single_family');
  });

  test('an unflagged lookup type is still adopted, and an UNKNOWN record type never overrides', async () => {
    if (!resolve) return;
    const adopted = await resolve({
      customer,
      turfProfile: null,
      propertyLookup: async () => ({ enriched: { propertyType: 'townhome', aiConfidence: 85 } }),
    });
    expect(adopted.propertyInput.propertyType).toBe('townhome');
    const unknownRecord = await resolve({
      customer,
      turfProfile: null,
      propertyLookup: async () => ({ propertyRecord: { propertyType: 'UNKNOWN' } }),
    });
    // Property records normalize a missing field to the TRUTHY string
    // 'UNKNOWN' — it must not eat the customer's saved classification.
    expect(unknownRecord.propertyInput.propertyType).toBe('single_family');
  });
});

describe('verify-flagged core dimensions never price a customer quote (pre-push P0s)', () => {
  const { _private } = require('../services/customer-pricing-ai');
  const resolve = _private?.resolvePropertyContext;
  const customer = {
    id: 'cust-flagged-dims',
    address_line1: '12 Verify Way',
    city: 'Bradenton',
    state: 'FL',
    zip: '34205',
    property_type: 'single_family',
  };

  test('flagged squareFootage / lotSize are not adopted — the measurement fails closed as missing', async () => {
    if (!resolve) return;
    const ctx = await resolve({
      customer,
      turfProfile: null,
      propertyLookup: async () => ({
        enriched: {
          homeSqFt: 2400,
          lotSqFt: 9500,
          fieldVerifyFlags: [
            { field: 'squareFootage', reason: 'conflicting AI/source evidence — verify before pricing', priority: 'HIGH' },
            { field: 'lotSize', reason: 'came from a weak source with low confidence', priority: 'HIGH' },
          ],
        },
      }),
    });
    // No review lane exists on this path, so a number the lookup itself said
    // to verify first cannot become an exact price — the request routes to
    // PROPERTY_DETAILS_NEEDED via the ordinary missing-measurement checks.
    expect(ctx.hasHomeSqFt).toBe(false);
    expect(ctx.hasLotSqFt).toBe(false);
    const unflagged = await resolve({
      customer,
      turfProfile: null,
      propertyLookup: async () => ({ enriched: { homeSqFt: 2400, lotSqFt: 9500 } }),
    });
    expect(unflagged.hasHomeSqFt).toBe(true);
    expect(unflagged.hasLotSqFt).toBe(true);
  });

  test('a stored lot survives a flagged lookup lotSize, and flagged stories keeps the default', async () => {
    if (!resolve) return;
    const ctx = await resolve({
      customer: { ...customer, lot_sqft: 8000 },
      turfProfile: null,
      propertyLookup: async () => ({
        enriched: {
          lotSqFt: 20000,
          stories: 3,
          fieldVerifyFlags: [
            { field: 'lotSize', reason: 'verify', priority: 'HIGH' },
            { field: 'stories', reason: 'verify', priority: 'HIGH' },
          ],
        },
      }),
    });
    expect(ctx.propertyInput.lotSqFt).toBe(8000);
    expect(ctx.propertyInput.stories).toBe(1);
  });

  test('the mutated record cannot re-introduce a rejected satellite property type', async () => {
    if (!resolve) return;
    const ctx = await resolve({
      customer,
      turfProfile: null,
      propertyLookup: async () => ({
        // applyVisionPropertyTypeEvidence mutates the RECORD in place —
        // both the enriched and record types carry the same unverified
        // satellite classification here, exactly as in prod.
        enriched: {
          propertyType: 'townhome',
          fieldVerifyFlags: [{ field: 'propertyType', reason: 'Satellite imagery suggests townhome — confirm before pricing', priority: 'MEDIUM' }],
        },
        propertyRecord: {
          propertyType: 'townhome',
          _propertyTypeSource: 'satellite',
          _fieldEvidence: { propertyType: { fieldVerify: true, sourceType: 'satellite' } },
        },
      }),
    });
    expect(ctx.propertyInput.propertyType).toBe('single_family');
  });
});

describe('an untrusted satellite turf estimate never becomes a lawn price', () => {
  const { _private } = require('../services/customer-pricing-ai');
  const resolve = _private?.resolvePropertyContext;
  const customer = {
    id: 'cust-turf-trust',
    address_line1: '77 Palmetto Row',
    city: 'Parrish',
    state: 'FL',
    zip: '34219',
  };

  test('a turf-flagged or low-confidence estimate is not adopted — the measurement fails closed', async () => {
    if (!resolve) return;
    const flagged = await resolve({
      customer,
      turfProfile: null,
      propertyLookup: async () => ({
        enriched: {
          estimatedTurfSf: 5200,
          aiConfidence: 88,
          fieldVerifyFlags: [{ field: 'estimatedTurfSf', reason: 'obstructed imagery — verify before pricing', priority: 'HIGH' }],
        },
      }),
    });
    expect(flagged.hasLawnSqFt).toBe(false);
    const lowConfidence = await resolve({
      customer,
      turfProfile: null,
      propertyLookup: async () => ({ enriched: { estimatedTurfSf: 5200, aiConfidence: 40 } }),
    });
    expect(lowConfidence.hasLawnSqFt).toBe(false);
    const trusted = await resolve({
      customer,
      turfProfile: null,
      propertyLookup: async () => ({ enriched: { estimatedTurfSf: 5200, aiConfidence: 88 } }),
    });
    expect(trusted.propertyInput.lawnSqFt).toBe(5200);
  });
});

describe('story provenance and record-backed structural facts (r6)', () => {
  const { _private } = require('../services/customer-pricing-ai');
  const resolve = _private?.resolvePropertyContext;
  const customer = {
    id: 'cust-stories-structural',
    address_line1: '31 Perimeter Pl',
    city: 'Venice',
    state: 'FL',
    zip: '34293',
  };

  test('a defaulted story count carries storiesSource so the pricers emit stories_estimated', async () => {
    if (!resolve) return;
    // Flagged stories read is discarded — provenance must say 'default' so
    // pest/termite add their review marker instead of silently pricing a
    // guessed one-story footprint.
    const flagged = await resolve({
      customer,
      turfProfile: null,
      propertyLookup: async () => ({
        enriched: {
          homeSqFt: 2400,
          stories: 2,
          fieldVerifyFlags: [{ field: 'stories', reason: 'conflicting evidence', priority: 'HIGH' }],
        },
      }),
    });
    expect(flagged.propertyInput.stories).toBe(1);
    expect(flagged.propertyInput.storiesSource).toBe('default');
    const noLookup = await resolve({ customer, turfProfile: null, propertyLookup: null });
    expect(noLookup.propertyInput.storiesSource).toBe('default');
    const adopted = await resolve({
      customer,
      turfProfile: null,
      propertyLookup: async () => ({ enriched: { stories: 2 } }),
    });
    expect(adopted.propertyInput.stories).toBe(2);
    expect(adopted.propertyInput.storiesSource).toBe('lookup');
  });

  test('a verify-flagged structural fact is withheld even when the record value is non-UNKNOWN', async () => {
    if (!resolve) return;
    const ctx = await resolve({
      customer,
      turfProfile: null,
      propertyLookup: async () => ({
        enriched: {
          fieldVerifyFlags: [
            { field: 'constructionMaterial', reason: 'conflicting AI/source evidence', priority: 'MEDIUM' },
          ],
        },
        propertyRecord: {
          // Merged from a weak listing — non-UNKNOWN, but flagged.
          constructionMaterial: 'WOOD_FRAME',
          foundationType: 'SLAB',
          _fieldEvidence: {
            constructionMaterial: { fieldVerify: true },
            roofType: { fieldVerify: true },
          },
          roofType: 'TILE',
        },
      }),
    });
    // Flagged via enriched flags AND via the record's own evidence.
    expect(ctx.propertyInput.constructionMaterial).toBeNull();
    expect(ctx.propertyInput.roofType).toBeNull();
    // Unflagged record fact still applies.
    expect(ctx.propertyInput.foundationType).toBe('SLAB');
  });
});

describe('risk notices vs evidence distrust, and yearBuilt gating (r7)', () => {
  const { _private } = require('../services/customer-pricing-ai');
  const resolve = _private?.resolvePropertyContext;
  const customer = {
    id: 'cust-risk-notice',
    address_line1: '5 Crawlspace Ct',
    city: 'Nokomis',
    state: 'FL',
    zip: '34275',
  };

  test('an authoritative WOOD_FRAME/CRAWLSPACE with only operational RISK flags still prices its modifiers', async () => {
    if (!resolve) return;
    const ctx = await resolve({
      customer,
      turfProfile: null,
      propertyLookup: async () => ({
        // The flag builder emits same-named notices for AUTHORITATIVE risky
        // values (wood frame = termite risk, crawlspace = different
        // treatment) — evidence is NOT weak, so the modifiers must apply.
        enriched: {
          fieldVerifyFlags: [
            { field: 'constructionMaterial', reason: 'Wood frame construction — higher termite risk, verify exterior condition', priority: 'MEDIUM' },
            { field: 'foundationType', reason: 'CRAWLSPACE foundation — termite treatment approach differs from standard slab', priority: 'HIGH' },
          ],
        },
        propertyRecord: {
          constructionMaterial: 'WOOD_FRAME',
          foundationType: 'CRAWLSPACE',
          _fieldEvidence: {
            constructionMaterial: { fieldVerify: false, sourceType: 'county' },
            foundationType: { fieldVerify: false, sourceType: 'county' },
          },
        },
      }),
    });
    // Dropping these would UNDERQUOTE exactly the risky homes the
    // multipliers exist for.
    expect(ctx.propertyInput.constructionMaterial).toBe('WOOD_FRAME');
    expect(ctx.propertyInput.foundationType).toBe('CRAWLSPACE');
  });

  test('a yearBuilt with disputed field evidence is withheld; an undisputed one prices', async () => {
    if (!resolve) return;
    const disputed = await resolve({
      customer,
      turfProfile: null,
      propertyLookup: async () => ({
        propertyRecord: {
          yearBuilt: 1962,
          _fieldEvidence: { yearBuilt: { fieldVerify: true } },
        },
      }),
    });
    expect(disputed.propertyInput.yearBuilt).toBeNull();
    const clean = await resolve({
      customer,
      turfProfile: null,
      propertyLookup: async () => ({ propertyRecord: { yearBuilt: 1962 } }),
    });
    expect(clean.propertyInput.yearBuilt).toBe(1962);
  });
});

describe('r8: unset tree counts, observed vision zero-turf', () => {
  const { _private } = require('../services/customer-pricing-ai');
  const resolve = _private?.resolvePropertyContext;
  const missing = _private?.missingPropertyFor || null;
  const customer = {
    id: 'cust-r8',
    address_line1: '2 Shellrock Way',
    city: 'Osprey',
    state: 'FL',
    zip: '34229',
    lot_sqft: 9000,
  };

  test('no lookup → treeCount stays ABSENT so the pricer density fallback (with its warning) runs', async () => {
    if (!resolve) return;
    const ctx = await resolve({ customer, turfProfile: null, propertyLookup: null });
    expect(ctx.propertyInput.features.treeCount).toBeUndefined();
    // A zero estimatedTreeCount is indistinguishable from missing (the
    // enriched payload coerces absent to 0) — also stays unset.
    const zeroCount = await resolve({
      customer,
      turfProfile: null,
      propertyLookup: async () => ({ enriched: { estimatedTreeCount: 0, aiConfidence: 90 } }),
    });
    expect(zeroCount.propertyInput.features.treeCount).toBeUndefined();
  });

  test('a trusted vision ZERO turf is an observed no-lawn property — lot inference must not resurrect it', async () => {
    if (!resolve) return;
    const ctx = await resolve({
      customer,
      turfProfile: null,
      propertyLookup: async () => ({
        enriched: { estimatedTurfSf: 0, turfSource: 'vision', aiConfidence: 90 },
      }),
    });
    expect(ctx.lawnKnownZero).toBe(true);
    expect(ctx.propertyInput.lawnSqFt).toBe(0);
    if (missing) {
      expect(missing(['lawn_care'], { ...ctx, hasHomeSqFt: true, palmCount: 0 })).toBe('outdoor_sqft');
    }
    // The synthetic no-basis zero (turfSource 'none') keeps the lot fallback.
    const synthetic = await resolve({
      customer,
      turfProfile: null,
      propertyLookup: async () => ({
        enriched: { estimatedTurfSf: 0, turfSource: 'none', aiConfidence: 90 },
      }),
    });
    expect(synthetic.lawnKnownZero).toBe(false);
    // An untrusted vision zero proves nothing either.
    const lowConf = await resolve({
      customer,
      turfProfile: null,
      propertyLookup: async () => ({
        enriched: { estimatedTurfSf: 0, turfSource: 'vision', aiConfidence: 30 },
      }),
    });
    expect(lowConf.lawnKnownZero).toBe(false);
  });
});

describe('r9: field-confident tree counts, story evidence, authoritative types, palm-only lookup skip', () => {
  const { _private } = require('../services/customer-pricing-ai');
  const resolve = _private?.resolvePropertyContext;
  const customer = {
    id: 'cust-r9',
    address_line1: '8 Provenance Pl',
    city: 'Sarasota',
    state: 'FL',
    zip: '34231',
    property_type: 'single_family',
  };

  test('a tree count without its field-level stamp (or with a low one) stays unset', async () => {
    if (!resolve) return;
    const unstamped = await resolve({
      customer,
      turfProfile: null,
      propertyLookup: async () => ({ enriched: { estimatedTreeCount: 12, aiConfidence: 88 } }),
    });
    expect(unstamped.propertyInput.features.treeCount).toBeUndefined();
    // Gap-filled from a lone 40-confidence provider riding a 73 blend.
    const gapFilled = await resolve({
      customer,
      turfProfile: null,
      propertyLookup: async () => ({ enriched: { estimatedTreeCount: 12, treeCountConfidence: 40, aiConfidence: 73 } }),
    });
    expect(gapFilled.propertyInput.features.treeCount).toBeUndefined();
  });

  test('an AI stories fallback without direct evidence prices as estimated, county stories as lookup', async () => {
    if (!resolve) return;
    const aiFallback = await resolve({
      customer,
      turfProfile: null,
      propertyLookup: async () => ({
        enriched: { stories: 2 },
        propertyRecord: {
          stories: 2,
          _storiesSource: 'ai',
          // Non-direct, low-confidence inference — no verify flag emitted.
          _storiesEvidence: { value: 2, basis: 'inferred', confidence: 'low', sourceUrl: null, sourceType: 'unknown' },
        },
      }),
    });
    expect(aiFallback.propertyInput.stories).toBe(2);
    // 'estimated' fires stories_estimated in the pest/termite pricers.
    expect(aiFallback.propertyInput.storiesSource).toBe('estimated');
    const county = await resolve({
      customer,
      turfProfile: null,
      propertyLookup: async () => ({ enriched: { stories: 2 } }),
    });
    expect(county.propertyInput.storiesSource).toBe('lookup');
  });

  test('an authoritative county type with a mere DISAGREEMENT verify flag still prices its adjustment', async () => {
    if (!resolve) return;
    const ctx = await resolve({
      customer,
      turfProfile: null,
      propertyLookup: async () => ({
        // mergePropertyRecords keeps the authoritative winner and sets
        // fieldVerify on disagreement — that flag alone is not weakness.
        propertyRecord: {
          propertyType: 'Townhome',
          _fieldEvidence: { propertyType: { fieldVerify: true, disagreement: true, sourceType: 'county' } },
        },
      }),
    });
    expect(ctx.propertyInput.propertyType).toBe('Townhome');
    // A weak/generic winner stays rejected.
    const weak = await resolve({
      customer,
      turfProfile: null,
      propertyLookup: async () => ({
        propertyRecord: {
          propertyType: 'Condo',
          _fieldEvidence: { propertyType: { fieldVerify: true, sourceType: 'generic' } },
        },
      }),
    });
    expect(weak.propertyInput.propertyType).toBe('single_family');
  });

  test('a palm-only request never invokes the property lookup', async () => {
    let lookedUp = false;
    const result = await buildCustomerPricingResponse({
      db: null,
      prompt: 'I am interested in palm injection',
      propertyLookup: async () => { lookedUp = true; return { enriched: { homeSqFt: 2200 } }; },
      customer: { ...customer, id: 'cust-palm-only' },
    });
    // Palm prices from the stored count alone; the lookup would spend
    // provider calls to produce the same PROPERTY_DETAILS_NEEDED answer.
    expect(lookedUp).toBe(false);
    expect(result.code).toBe('PROPERTY_DETAILS_NEEDED');
  });
});

describe('planStart hint (GATE_PORTAL_PLAN_START)', () => {
  const restart = require('../services/cancellation-resolution/restart');
  const ask = (customer, db = null, prompt = 'I am interested in adding lawn care', includePlanStartHint = true) => buildCustomerPricingResponse({
    db,
    propertyLookup: async () => ({ enriched: { homeSqFt: 2200 } }),
    prompt,
    customer,
    includePlanStartHint,
  });
  // A plain account: no plan membership on the row (propertyCustomer defaults to a Bronze member).
  const plain = (overrides = {}) => propertyCustomer({
    id: 'cust-lead', active: true, pipeline_stage: 'new_lead', waveguard_tier: null, monthly_rate: null, ...overrides,
  });
  const crossSell = require('../services/service-report/cross-sell');
  const realPremisesProof = crossSell.customerHasOnlyPrimaryPremises;
  let owns;
  let premises;
  let otherProfile;
  let seed;
  beforeEach(() => {
    // The accepted-estimate seed the mint prices with: none on file unless a test says so.
    seed = jest.spyOn(crossSell, 'loadEstimateSeed').mockResolvedValue(null);
    owns = jest.spyOn(restart, 'ownsAnyRecurringService').mockResolvedValue(false);
    // The strict proof's account read (another profile on the account); plan-start.test.js runs it on rows.
    otherProfile = jest.spyOn(restart, 'accountHasOtherProfile').mockResolvedValue(false);
    // The mint's single-premises proof, at its home (cross-sell); the street checks run for real.
    premises = jest.spyOn(crossSell, 'customerHasOnlyPrimaryPremises').mockResolvedValue(true);
  });
  afterEach(() => { delete process.env.GATE_PORTAL_PLAN_START; owns.mockRestore(); premises.mockRestore(); otherProfile.mockRestore(); seed.mockRestore(); });

  test('absent unless the caller asks: the report cross-sell and portal-offer answers run no plan-start reads (codex pre-push P1)', async () => {
    process.env.GATE_PORTAL_PLAN_START = 'true';
    const result = await ask(plain(), null, undefined, false);
    expect(result.options.some((o) => o.serviceKey === 'lawn_care' && o.monthly > 0 && !o.manualReview)).toBe(true);
    expect('planStart' in result).toBe(false);
    expect(owns).not.toHaveBeenCalled();
    expect(premises).not.toHaveBeenCalled();
    expect(seed).not.toHaveBeenCalled();
  });

  test('a turf profile that cannot be read: no lawn button, as the mint refuses that price; the lawn is still priced (codex pre-push P0)', async () => {
    process.env.GATE_PORTAL_PLAN_START = 'true';
    const turfReadFails = (table) => {
      const q = dbForTables({})(table);
      if (table === 'customer_turf_profiles') q.first = () => Promise.reject(new Error('pg down'));
      return q;
    };
    // The same answer with a readable (absent) profile offers the button.
    expect((await ask(plain(), dbForTables({}))).planStart?.optionIds?.length).toBeGreaterThan(0);
    const result = await ask(plain(), turfReadFails);
    expect(result.options.some((o) => o.serviceKey === 'lawn_care' && o.monthly > 0 && !o.manualReview)).toBe(true);
    expect('planStart' in result).toBe(false);
    // A pest price reads no turf facts, so its button stays.
    const pest = await buildCustomerPricingResponse({
      db: turfReadFails,
      propertyLookup: async () => ({ enriched: { homeSqFt: 2200, lotSqFt: 7000, stories: 1 } }),
      prompt: 'I am interested in adding pest control',
      customer: plain(),
      includePlanStartHint: true,
    });
    expect(pest.planStart).toEqual({ optionIds: ['pest-quarterly'] });
  });

  test('applies the mint\'s seed checks: no button for a price the mint would refuse (codex pre-push P1)', async () => {
    process.env.GATE_PORTAL_PLAN_START = 'true';
    // The seed is read at the street the strict premises proof returned.
    expect((await ask(plain())).planStart?.optionIds?.length).toBeGreaterThan(0);
    expect(seed).toHaveBeenCalledWith(null, 'cust-lead', expect.stringMatching(/^1/));
    // An accepted estimate there carried its own field-verification markers: no option books.
    seed.mockResolvedValue({ requiresFieldVerification: true });
    expect('planStart' in await ask(plain())).toBe(false);
    // An ambiguous zero tree count refuses only a Tree & Shrub price.
    seed.mockResolvedValue({ zeroTreeCountAmbiguous: true });
    expect((await ask(plain())).planStart?.optionIds?.length).toBeGreaterThan(0);
    const trees = await ask(plain(), null, 'I am interested in adding tree and shrub care');
    expect(trees.options.some((o) => o.serviceKey === 'tree_shrub')).toBe(true);
    expect('planStart' in trees).toBe(false);
    // An unreadable seed fails closed, as the mint does.
    seed.mockRejectedValue(new Error('seed read failed'));
    expect('planStart' in await ask(plain())).toBe(false);
  });

  test('lists the options the route can book, only when the gate is on and the account has no plan', async () => {
    process.env.GATE_PORTAL_PLAN_START = 'true';
    const result = await ask(plain());
    expect(result.ok).toBe(true);
    const bookable = result.options.filter((o) => o.serviceKey === 'lawn_care' && o.monthly > 0 && !o.manualReview && o.confidence !== 'low').map((o) => o.id);
    expect(bookable.length).toBeGreaterThan(0);
    expect(result.planStart).toEqual({ optionIds: bookable });
    // The account-wide read (rodent and commercial rows, prepay terms) runs only for a plain account.
    expect(owns).toHaveBeenCalledWith(null, 'cust-lead');
    // The strict proof, as the mint runs it: an unresolvable visit link fails it (codex pre-push P1).
    expect(premises).toHaveBeenCalledWith(null, 'cust-lead', expect.objectContaining({ id: 'cust-lead' }), expect.any(String), { unresolvedFails: true });
    expect(otherProfile).toHaveBeenCalledWith(null, expect.objectContaining({ id: 'cust-lead' }));
  });

  test('absent for an account with another profile: the strict proof reads the whole account (codex pre-push r16 P0)', async () => {
    process.env.GATE_PORTAL_PLAN_START = 'true';
    otherProfile.mockResolvedValue(true);
    expect('planStart' in await ask(plain())).toBe(false);
    otherProfile.mockRejectedValue(new Error('pg down'));
    expect('planStart' in await ask(plain())).toBe(false);
  });

  test('absent for a multi-home account: the mint prices only an account on one provable premises (codex pre-push P1)', async () => {
    process.env.GATE_PORTAL_PLAN_START = 'true';
    premises.mockImplementation(realPremisesProof);
    expect('planStart' in await ask(plain({ has_multi_home: true }))).toBe(false);
    expect(premises).toHaveBeenCalledWith(null, 'cust-lead', expect.objectContaining({ has_multi_home: true }), expect.any(String), { unresolvedFails: true });
  });

  test('absent when the premises proof says no or fails, or the account has no street with a city or zip, or a first line with no house number (codex pre-push r31 P1)', async () => {
    process.env.GATE_PORTAL_PLAN_START = 'true';
    premises.mockResolvedValueOnce(false);
    expect('planStart' in await ask(plain())).toBe(false);
    premises.mockRejectedValueOnce(new Error('pg down'));
    expect('planStart' in await ask(plain())).toBe(false);
    premises.mockClear();
    for (const street of [{ address_line1: null }, { city: null, zip: null }, { address_line1: '', address_line2: 'Apt 4' }, { address_line1: 'Apt 4' }, { address_line1: '4B' }, { address_line1: 'Main St' }]) {
      const result = await ask(plain(street));
      // Still priced: only the street check turns booking off.
      expect(result.options.some((o) => o.serviceKey === 'lawn_care' && o.monthly > 0 && !o.manualReview)).toBe(true);
      expect('planStart' in result).toBe(false);
    }
    expect(premises).not.toHaveBeenCalled();
  });

  test('absent for an address the mint refuses: with no city, a unit line such as "Building 2" reads back as the city (codex pre-push P1)', async () => {
    process.env.GATE_PORTAL_PLAN_START = 'true';
    const result = await ask(plain({ address_line2: 'Building 2', city: null }));
    // Still priced: only the address check turns booking off.
    expect(result.options.some((o) => o.serviceKey === 'lawn_care' && o.monthly > 0 && !o.manualReview)).toBe(true);
    expect('planStart' in result).toBe(false);
    // A unit line the parser knows reads back as the same home and keeps the button.
    expect((await ask(plain({ address_line2: 'Apt 4', city: null }))).planStart?.optionIds?.length).toBeGreaterThan(0);
  });

  test('never lists a mosquito option: a mosquito-only plan adds a setup fee its line does not declare', async () => {
    process.env.GATE_PORTAL_PLAN_START = 'true';
    const result = await ask(plain(), null, 'I am interested in adding mosquito service');
    expect(result.options.some((o) => o.serviceKey === 'mosquito' && o.monthly > 0 && !o.manualReview)).toBe(true);
    expect((result.planStart?.optionIds || []).filter((id) => id.startsWith('mosquito'))).toEqual([]);
  });

  test('never lists a low-confidence option, even with no manual-review flag: the mint refuses that line (codex pre-push P1)', async () => {
    process.env.GATE_PORTAL_PLAN_START = 'true';
    const engine = require('../services/pricing-engine');
    const real = engine.generateEstimate;
    // Today's engine answer with one field changed: every line graded LOW (any case), no review flag.
    const spy = jest.spyOn(engine, 'generateEstimate').mockImplementation((...args) => {
      const estimate = real(...args);
      for (const line of estimate?.lineItems || []) if (line) line.pricingConfidence = 'LOW';
      return estimate;
    });
    try {
      const result = await ask(plain());
      expect(result.options.some((o) => o.serviceKey === 'lawn_care' && o.monthly > 0 && !o.manualReview && o.confidence === 'LOW')).toBe(true);
      expect('planStart' in result).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });

  test.each([
    ['a heuristic turf basis at medium confidence', (line) => { line.turfBasis = 'plausibleMaxTurfCap'; line.pricingConfidence = 'medium'; }],
    ['a measurement the line still needs', (line) => { line.requiresMeasurement = true; }],
  ])('never lists an option the mint\'s review check refuses, with no manual-review flag on the card: %s (codex pre-push P1)', async (_label, mark) => {
    process.env.GATE_PORTAL_PLAN_START = 'true';
    const engine = require('../services/pricing-engine');
    const real = engine.generateEstimate;
    const spy = jest.spyOn(engine, 'generateEstimate').mockImplementation((...args) => {
      const estimate = real(...args);
      for (const line of estimate?.lineItems || []) if (line) mark(line);
      return estimate;
    });
    try {
      const result = await ask(plain());
      expect(result.options.some((o) => o.serviceKey === 'lawn_care' && o.monthly > 0 && !o.manualReview && o.confidence !== 'low')).toBe(true);
      expect('planStart' in result).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });

  test('absent for an account stored as commercial, even when a trusted lookup prices it residential: the mint refuses it (codex pre-push P0)', async () => {
    process.env.GATE_PORTAL_PLAN_START = 'true';
    const askWith = (customer) => buildCustomerPricingResponse({
      db: null,
      propertyLookup: async () => ({ enriched: { homeSqFt: 2200, propertyType: 'single_family' } }),
      prompt: 'I am interested in adding lawn care',
      customer,
      includePlanStartHint: true,
    });
    expect((await askWith(plain())).planStart?.optionIds?.length).toBeGreaterThan(0);
    const commercial = await askWith(plain({ property_type: 'commercial' }));
    expect(commercial.options.some((o) => o.serviceKey === 'lawn_care' && o.monthly > 0 && !o.manualReview)).toBe(true);
    expect('planStart' in commercial).toBe(false);
  });

  test('absent when the gate is off, so the pricing answer is byte-identical to today', async () => {
    const result = await ask(plain());
    expect('planStart' in result).toBe(false);
    expect(owns).not.toHaveBeenCalled();
  });

  test('absent for a member (a current or owned recurring service), a member by the row, and a churned account', async () => {
    process.env.GATE_PORTAL_PLAN_START = 'true';
    const member = propertyCustomer({ id: 'cust-member', active: true, pipeline_stage: 'active_customer' });
    const owned = await ask(member, activePlanDb(member.id, ['Quarterly Pest Control']));
    expect(owned.ok).toBe(true);
    expect('planStart' in owned).toBe(false);
    for (const membership of [{ waveguard_tier: 'Silver' }, { billing_mode: 'annual_prepay' }, { monthly_rate: 45 }]) {
      expect('planStart' in await ask(plain(membership))).toBe(false);
    }
    const churned = await ask(plain({ id: 'cust-gone', active: false, pipeline_stage: 'churned' }));
    expect('planStart' in churned).toBe(false);
    expect(owns).not.toHaveBeenCalled();
  });

  test('absent when a row the pricing loaders skip (rodent, commercial) or a prepay term owns a plan, or the read fails', async () => {
    process.env.GATE_PORTAL_PLAN_START = 'true';
    owns.mockResolvedValueOnce(true);
    expect('planStart' in await ask(plain())).toBe(false);
    owns.mockRejectedValueOnce(new Error('pg down'));
    expect('planStart' in await ask(plain())).toBe(false);
  });

  test('pest offers quarterly only: the estimate page opens a pest estimate on quarterly', async () => {
    process.env.GATE_PORTAL_PLAN_START = 'true';
    // Full property facts, so every pest option prices without a review marker.
    const result = await buildCustomerPricingResponse({
      db: null,
      propertyLookup: async () => ({ enriched: { homeSqFt: 2200, lotSqFt: 7000, stories: 1 } }),
      prompt: 'I am interested in adding pest control',
      customer: plain(),
      includePlanStartHint: true,
    });
    const priced = result.options.filter((o) => o.monthly > 0 && !o.manualReview).map((o) => o.id);
    expect(priced).toEqual(['pest-quarterly', 'pest-bimonthly', 'pest-monthly']);
    expect(result.planStart).toEqual({ optionIds: ['pest-quarterly'] });
  });

  test('absent for an account whose active flag is NULL (customer auth reads it as inactive)', async () => {
    process.env.GATE_PORTAL_PLAN_START = 'true';
    expect('planStart' in await ask(plain({ active: null }))).toBe(false);
    expect(owns).not.toHaveBeenCalled();
  });

  test('a service the route cannot book (rodent bait) is never offered', async () => {
    process.env.GATE_PORTAL_PLAN_START = 'true';
    const result = await ask(plain(), null, 'Can you add rodent bait stations?');
    expect(result.options.every((o) => o.serviceKey === 'rodent_bait')).toBe(true);
    expect('planStart' in result).toBe(false);
  });
});

// GATE_CAGE_TWO_SIZES (owner 2026-11-19, "hold"): the lookup now sizes a cage
// Medium or Large, but an automatic customer price keeps today's manual-quote
// hold for a cage the four sizes call Large or Oversized (poolCageLegacySize).
describe('GATE_CAGE_TWO_SIZES keeps the manual-quote hold in the customer price assistant', () => {
  const { _private } = require('../services/customer-pricing-ai');
  const TWO_SIZES = 'GATE_CAGE_TWO_SIZES';
  let prior;
  beforeAll(() => { prior = process.env[TWO_SIZES]; });
  afterAll(() => {
    if (prior === undefined) delete process.env[TWO_SIZES];
    else process.env[TWO_SIZES] = prior;
  });
  beforeEach(() => { delete process.env[TWO_SIZES]; });

  const lookupWith = (cage) => async () => ({
    enriched: {
      homeSqFt: 2200, lotSqFt: 8000, stories: 1,
      pool: 'YES', poolSource: 'county', poolCage: 'YES',
      ...cage,
    },
    propertyRecord: {},
  });
  const features = async (cage, propertySeed = null) => (await _private.resolvePropertyContext({
    customer: propertyCustomer({ id: 'cust-cage-hold' }),
    turfProfile: null,
    propertyLookup: lookupWith(cage),
    propertySeed,
  })).propertyInput.features;

  test('gate on: confirmed lookup-backed Medium and Large cages price cleanly without poolCageReview', async () => {
    process.env[TWO_SIZES] = 'true';
    const f = await features({ poolCageSize: 'MEDIUM', poolCageLegacySize: 'LARGE' });
    expect(f).toMatchObject({ poolCage: true, poolCageSize: 'medium' });
    expect(f.poolCageReview).toBeUndefined();
    const byArea = await features({ poolCageSqft: 750, poolCageSize: 'MEDIUM', poolCageLegacySize: 'MEDIUM' });
    expect(byArea.poolCageReview).toBeUndefined();
    const large = await features({ poolCageSize: 'LARGE', poolCageLegacySize: 'OVERSIZED' });
    expect(large).toMatchObject({ poolCageSize: 'large' });
    expect(large.poolCageReview).toBeUndefined();
  });

  test('gate on: a four-size answer of Medium or less, or no answer, is not held', async () => {
    process.env[TWO_SIZES] = 'true';
    expect((await features({ poolCageSize: 'MEDIUM', poolCageLegacySize: 'MEDIUM' })).poolCageReview).toBeUndefined();
    expect((await features({ poolCageSize: 'MEDIUM' })).poolCageReview).toBeUndefined();
  });

  test('gate off: no flag, even with a four-size answer on the profile', async () => {
    const f = await features({ poolCageSize: 'MEDIUM', poolCageLegacySize: 'LARGE' });
    expect(f.poolCageReview).toBeUndefined();
  });

  test('gate on: a seed-backed size with no cage evidence is held (a person quotes); the lookup\'s size does not back it', async () => {
    process.env[TWO_SIZES] = 'true';
    // The lookup is silent on the cage size here, so the seed fills it.
    const f = await features(
      { poolCage: 'YES', poolCageSize: undefined, poolCageLegacySize: 'LARGE', pool: 'NO' },
      { homeSqFt: 2200, lotSqFt: 8000, stories: 1, storiesSource: 'lookup', features: { poolCage: true, poolCageSize: 'small' } },
    );
    expect(f).toMatchObject({ poolCageSize: 'small', poolCageReview: true });
    // An undecided cage (POSSIBLE) is not lookup-backed: the seed's size prices, and with no
    // evidence of its own it is held.
    const undecided = await features(
      { poolCage: 'POSSIBLE', poolCageSize: 'MEDIUM', poolCageLegacySize: 'LARGE', pool: 'NO' },
      { homeSqFt: 2200, lotSqFt: 8000, stories: 1, storiesSource: 'lookup', features: { poolCage: true, poolCageSize: 'medium' } },
    );
    expect(undecided).toMatchObject({ poolCage: true, poolCageSize: 'medium', poolCageReview: true });
  });

  // The flag follows the same evidence as the size: a current lookup decides it, and a
  // seed's own flag travels only with a size the seed supplied.
  const seedWith = (seedFeatures) => ({
    homeSqFt: 2200, lotSqFt: 8000, stories: 1, storiesSource: 'lookup', features: seedFeatures,
  });

  test('gate on: a current lookup-backed Medium or Large cage removes a stale seeded flag, and the offer is priced', async () => {
    process.env[TWO_SIZES] = 'true';
    const seed = seedWith({ poolCage: true, poolCageSize: 'large', poolCageReview: true });
    const f = await features({ poolCageSqft: 500, poolCageSize: 'MEDIUM', poolCageLegacySize: 'MEDIUM' }, seed);
    expect(f).toMatchObject({ poolCage: true, poolCageSize: 'medium' });
    expect(f.poolCageReview).toBeUndefined();
    const f750 = await features({ poolCageSqft: 750, poolCageSize: 'MEDIUM', poolCageLegacySize: 'LARGE' }, seed);
    expect(f750.poolCageReview).toBeUndefined();
    const offer = await buildCustomerPricingResponse({
      db: null,
      propertyLookup: lookupWith({ poolCageSqft: 500, poolCageSize: 'MEDIUM', poolCageLegacySize: 'MEDIUM' }),
      prompt: 'I am interested in adding pest control',
      customer: propertyCustomer({ id: 'cust-cage-hold-seed' }),
      propertySeed: seed,
    });
    expect(offer.options[0].manualReview).toBe(false);
  });

  test('a seed-backed size keeps the seed\'s own flag (the lookup did not decide the size)', async () => {
    process.env[TWO_SIZES] = 'true';
    const undecided = { poolCage: 'POSSIBLE', poolCageSize: 'MEDIUM', poolCageLegacySize: 'MEDIUM', pool: 'NO' };
    const kept = await features(undecided, seedWith({ poolCage: true, poolCageSize: 'large', poolCageReview: true }));
    expect(kept).toMatchObject({ poolCageSize: 'large', poolCageReview: true });
    // With no flag of its own and no evidence, the one resolver still holds it.
    const noFlag = await features(undecided, seedWith({ poolCage: true, poolCageSize: 'large' }));
    expect(noFlag.poolCageReview).toBe(true);
  });

  // A seeded size is held only when cage evidence is missing or conflicts with saved Large/Oversized.
  describe('a seeded cage on a lookup miss', () => {
    const seedFeaturesFor = async (cageEvidence, size = 'medium') => (await _private.resolvePropertyContext({
      customer: propertyCustomer({ id: 'cust-cage-seed-evidence' }),
      turfProfile: null,
      propertyLookup: async () => null,
      propertySeed: {
        homeSqFt: 2200, lotSqFt: 8000, stories: 1, storiesSource: 'lookup',
        features: { poolCage: true, poolCageSize: size },
        ...(cageEvidence ? { cageEvidence } : {}),
      },
    })).propertyInput.features;

    test('gate on: confirmed 500/750 sf Medium and 1,200 sf Large seeds are not held', async () => {
      process.env[TWO_SIZES] = 'true';
      expect((await seedFeaturesFor({ poolCageSqft: 500 })).poolCageReview).toBeUndefined();
      expect((await seedFeaturesFor({ poolCageSqft: 750 })).poolCageReview).toBeUndefined();
      expect((await seedFeaturesFor({ poolCageSqft: 1200 }, 'large')).poolCageReview).toBeUndefined();
    });

    test('gate on: missing evidence or conflicting saved Oversized/Large stays held and marks manualReview', async () => {
      process.env[TWO_SIZES] = 'true';
      expect((await seedFeaturesFor(null)).poolCageReview).toBe(true);
      expect((await seedFeaturesFor({ poolCageSqft: 500 }, 'oversized')).poolCageReview).toBe(true);
      expect((await seedFeaturesFor({ poolCageSqft: 500 }, 'large')).poolCageReview).toBe(true);
      const conflictOffer = await buildCustomerPricingResponse({
        db: null,
        propertyLookup: async () => null,
        prompt: 'I am interested in adding pest control',
        customer: propertyCustomer({ id: 'cust-cage-conflict-seed' }),
        propertySeed: {
          homeSqFt: 2200, lotSqFt: 8000, stories: 1, storiesSource: 'lookup',
          features: { poolCage: true, poolCageSize: 'oversized' },
          cageEvidence: { poolCageSqft: 500 },
        },
      });
      expect(conflictOffer.options[0].manualReview).toBe(true);
    });

    test('gate off: the same evidence gives no flag', async () => {
      expect((await seedFeaturesFor({ poolCageSqft: 750 })).poolCageReview).toBeUndefined();
    });

    test('the lookup still decides when it backs the size (a current Medium cage clears the seed evidence)', async () => {
      process.env[TWO_SIZES] = 'true';
      const f = (await _private.resolvePropertyContext({
        customer: propertyCustomer({ id: 'cust-cage-seed-evidence-lookup' }),
        turfProfile: null,
        propertyLookup: lookupWith({ poolCageSqft: 500, poolCageSize: 'MEDIUM', poolCageLegacySize: 'MEDIUM' }),
        propertySeed: {
          homeSqFt: 2200, lotSqFt: 8000, stories: 1, storiesSource: 'lookup',
          features: { poolCage: true, poolCageSize: 'medium' }, cageEvidence: { poolCageSqft: 750 },
        },
      })).propertyInput.features;
      expect(f.poolCageReview).toBeUndefined();
    });
  });

  test('gate on: measured Medium and Large cages price cleanly without manual review (2026-12-15 ruling)', async () => {
    process.env[TWO_SIZES] = 'true';
    const run = (cage) => buildCustomerPricingResponse({
      db: null,
      propertyLookup: lookupWith(cage),
      prompt: 'I am interested in adding pest control',
      customer: propertyCustomer({ id: 'cust-cage-hold-opt' }),
    });
    const medLegacyLarge = await run({ poolCageSize: 'MEDIUM', poolCageLegacySize: 'LARGE' });
    const plain = await run({ poolCageSize: 'MEDIUM', poolCageLegacySize: 'MEDIUM' });
    const large = await run({ poolCageSize: 'LARGE', poolCageLegacySize: 'OVERSIZED' });
    expect(medLegacyLarge.options[0].manualReview).toBe(false);
    expect(plain.options[0].manualReview).toBe(false);
    expect(medLegacyLarge.options[0].perVisit).toBe(plain.options[0].perVisit);
    expect(large.options[0].manualReview).toBe(false);
    expect(large.options[0].perVisit).toBeGreaterThan(plain.options[0].perVisit);
    delete process.env[TWO_SIZES];
    const off = await run({ poolCageSize: 'MEDIUM', poolCageLegacySize: 'LARGE' });
    expect(off.options[0].manualReview).toBe(false);
  });
});

// strictPriceSettings (opt-in, for a caller that prices with nobody watching): the standard pest plan's price
// for an account that may start a plan, from price settings that are loaded and are the rows' own. The default
// stays as it was: it answers from what the engine holds, and it asks none of the strict rules.
// The stamp of the raw price sources (engineContext.pricingSourceStamp): the mint reads the customer row and the
// turf profile again under its lock and compares them with it, field by field. The pricer makes it once for a
// request, from those two rows alone, and each option carries its own copy.
describe('the price source stamp of an option (includeEngineContext)', () => {
  const customer = propertyCustomer({ id: 'cust-stamp', waveguard_tier: null, monthly_rate: null, bed_sqft: 300, palm_count: 2 });
  const ask = (turfProfiles, extra = {}) => buildCustomerPricingResponse({
    db: dbForTables({ customers: [customer], scheduled_services: [], customer_turf_profiles: turfProfiles }),
    propertyLookup: async () => ({ enriched: { homeSqFt: 2200, stories: 1 } }),
    prompt: 'I am interested in adding pest control and mosquito service',
    customer,
    includeEngineContext: true,
    ...extra,
  });
  const FROM_CUSTOMER = { lot_sqft: 7000, property_sqft: 2200, bed_sqft: 300, palm_count: 2, lawn_type: 'St. Augustine' };
  const stamps = (result) => result.options.map((option) => option.engineContext.pricingSourceStamp);

  test('every option carries the seven raw sources, and a copy of its own', async () => {
    const result = await ask([{ customer_id: customer.id, lawn_sqft: 4500, track_key: 'A', grass_type: 'St. Augustine' }]);
    expect(result.options.length).toBeGreaterThan(1);
    stamps(result).forEach((stamp) => expect(stamp).toEqual({ ...FROM_CUSTOMER, turf_lawn_sqft: 4500, turf_track_key: 'A' }));
    expect(new Set(stamps(result)).size).toBe(result.options.length);
  });

  test('a source that is not on file is null, and the grass type stands in for a missing track', async () => {
    const noProfile = await ask([], { customer: { ...customer, bed_sqft: undefined, palm_count: undefined } });
    stamps(noProfile).forEach((stamp) => expect(stamp).toEqual({ ...FROM_CUSTOMER, bed_sqft: null, palm_count: null, turf_lawn_sqft: null, turf_track_key: null }));
    const noTrack = await ask([{ customer_id: customer.id, lawn_sqft: 0, grass_type: 'Zoysia' }]);
    stamps(noTrack).forEach((stamp) => expect(stamp).toEqual({ ...FROM_CUSTOMER, turf_lawn_sqft: 0, turf_track_key: 'Zoysia' }));
  });

  test('without the option no engine context is in the answer', async () => {
    const result = await ask([], { includeEngineContext: false });
    expect(result.options.length).toBeGreaterThan(1);
    expect(result.options.every((option) => option.engineContext === undefined)).toBe(true);
  });
});

describe('strictPriceSettings', () => {
  const pricingEngine = require('../services/pricing-engine');
  const bridge = require('../services/pricing-engine/db-bridge');
  const proof = require('../services/plan-start-eligibility');
  // The bridge's one answer for a price nobody watches (its own suite proves what it means:
  // pricing-engine-pest-price-rows.test.js). The spy does what the bridge does after a refresh that holds: it
  // runs the pricer's engine calls and answers their value. The default path never asks it; it uses the shared
  // refresh.
  const priceOnHeldSettings = async (priceOptions) => ({ priced: true, value: priceOptions() });
  let ownSettings;
  let needsSync;
  let sync;
  let blocker;
  let resolvedBlocker;
  beforeEach(() => {
    ownSettings = jest.spyOn(bridge, 'withSettingsForUnattendedPrice').mockImplementation(priceOnHeldSettings);
    needsSync = jest.spyOn(pricingEngine, 'needsSync').mockReturnValue(false);
    sync = jest.spyOn(pricingEngine, 'syncConstantsFromDB').mockResolvedValue(true);
    blocker = jest.spyOn(proof, 'planStartBlocker').mockResolvedValue(null);
    // The shared answer's rule for the type of the resolved property (its own suite: plan-start-eligibility.test.js).
    resolvedBlocker = jest.spyOn(proof, 'resolvedPropertyTypeBlocker').mockResolvedValue(null);
  });
  afterEach(() => { [ownSettings, needsSync, sync, blocker, resolvedBlocker].forEach((spy) => spy.mockRestore()); });

  const customer = propertyCustomer({ id: 'cust-strict', waveguard_tier: null, monthly_rate: null });
  // A handle the default path could refresh from (the refresh itself is the spy above).
  const refreshable = (tables = { customers: [customer], scheduled_services: [] }) => Object.assign(dbForTables(tables), { schema: { hasTable: async () => false } });
  // A home the engine prices with no review marker: its size and its story count are both known.
  const price = (extra = {}) => buildCustomerPricingResponse({
    db: refreshable(),
    propertyLookup: async () => ({ enriched: { homeSqFt: 2200, stories: 1 } }),
    prompt: 'I am interested in adding pest control',
    customer,
    ...extra,
  });
  const strict = (extra = {}) => price({ strictPriceSettings: true, ...extra });
  const UNAVAILABLE = { code: 'PRICING_CONFIG_UNAVAILABLE' };
  const expectPriced = (result) => {
    expect(result.options.length).toBeGreaterThan(0);
    expect(result.options.every((option) => option.serviceKey === 'pest_control')).toBe(true);
  };

  test('strict prices pest control for an account that may start a plan', async () => {
    const result = await strict();
    expectPriced(result);
    expect(result.currentServices).toEqual([]);
  });

  test.each([
    ['no database handle', { db: null }],
    ['a customer with no id', { customer: { ...customer, id: null } }],
  ])('strict with %s is a mistake of the caller, never a price', async (_label, extra) => {
    await expect(strict(extra)).rejects.toThrow('strictPriceSettings needs a database handle and a customer id');
    expect(blocker).not.toHaveBeenCalled();
  });

  // The settings are read on the app's connection, one strict caller at a time. A caller that waits there with a
  // transaction open keeps a connection of the same pool, and enough of them leave none for that read.
  test('strict on a transaction is a mistake of the caller, refused before any read; the default takes one as before', async () => {
    const inTransaction = () => Object.assign(refreshable(), { isTransaction: true });
    await expect(strict({ db: inTransaction() })).rejects.toThrow('strictPriceSettings needs a database handle that is not a transaction');
    expect(blocker).not.toHaveBeenCalled();
    expect(ownSettings).not.toHaveBeenCalled();
    expectPriced(await price({ db: inTransaction() }));
    // A handle that only says it is no transaction is taken.
    expectPriced(await strict({ db: Object.assign(refreshable(), { isTransaction: false }) }));
  });

  describe('the account', () => {
    test.each(['not_live', 'commercial', 'has_plan'])('an account the shared answer blocks (%s) is refused before any property lookup or load of the settings', async (reason) => {
      blocker.mockResolvedValue(reason);
      const db = refreshable();
      const propertyLookup = jest.fn(async () => ({ enriched: { homeSqFt: 2200 } }));
      await expect(strict({ db, propertyLookup })).rejects.toMatchObject({ code: 'PLAN_START_BLOCKED', blocker: reason });
      expect(blocker).toHaveBeenCalledWith(db, customer.id);
      expect(propertyLookup).not.toHaveBeenCalled();
      expect(ownSettings).not.toHaveBeenCalled();
    });

    test('a failed read of the shared answer throws as it is: an outage is never "this account has no plan"', async () => {
      blocker.mockRejectedValue(new Error('customers read down'));
      const propertyLookup = jest.fn(async () => ({ enriched: { homeSqFt: 2200 } }));
      await expect(strict({ propertyLookup })).rejects.toThrow('customers read down');
      expect(propertyLookup).not.toHaveBeenCalled();
    });

    // The pricer's own read of the calendar, at the priced property. The shared answer clears the account here
    // (the spy), so this is the pricer's rule alone.
    test.each([
      ['lawn care', ['Lawn Care']],
      ['pest control', ['Quarterly Pest Control']],
      ['termite bait monitoring', ['Termite Bait Monitoring']],
    ])('a recurring %s visit that the pricer itself reads refuses the account, also when the shared answer clears it', async (_label, serviceTypes) => {
      const db = Object.assign(activePlanDb(customer.id, serviceTypes), { schema: { hasTable: async () => false } });
      const propertyLookup = jest.fn(async () => ({ enriched: { homeSqFt: 2200 } }));
      await expect(strict({ db, propertyLookup })).rejects.toMatchObject({ code: 'PLAN_START_BLOCKED', blocker: 'has_plan' });
      expect(propertyLookup).not.toHaveBeenCalled();
    });

    // The shared answer reads the account's records. The property the engine prices is resolved after it, and
    // an estimate seed (or a lookup) can name a type the account row does not carry. The engine prices a
    // commercial property by its commercial rules, which the bridge's answer does not cover.
    test.each(['commercial', 'office', 'warehouse'])('a property that the estimate seed resolves as %s is refused as a business, before the settings are loaded and the engine prices', async (propertyType) => {
      const engine = jest.spyOn(pricingEngine, 'generateEstimate');
      try {
        await expect(strict({ propertySeed: { propertyType } })).rejects.toMatchObject({ code: 'PLAN_START_BLOCKED', blocker: 'commercial' });
        expect(ownSettings).not.toHaveBeenCalled();
        expect(engine).not.toHaveBeenCalled();
      } finally {
        engine.mockRestore();
      }
    });

    test('a property that the lookup resolves as a business is refused too, after the lookup and before the settings are loaded and the engine prices', async () => {
      const engine = jest.spyOn(pricingEngine, 'generateEstimate');
      const propertyLookup = jest.fn(async () => ({ enriched: { homeSqFt: 2200, propertyType: 'commercial', aiConfidence: 85 } }));
      try {
        await expect(strict({ propertyLookup })).rejects.toMatchObject({ code: 'PLAN_START_BLOCKED', blocker: 'commercial' });
        expect(propertyLookup).toHaveBeenCalledTimes(1);
        expect(ownSettings).not.toHaveBeenCalled();
        expect(engine).not.toHaveBeenCalled();
      } finally {
        engine.mockRestore();
      }
    });

    test('a home type from the estimate seed is priced, and the default does not refuse a business property', async () => {
      expectPriced(await strict({ propertySeed: { propertyType: 'townhome_end' } }));
      await expect(price({ propertySeed: { propertyType: 'commercial' } })).resolves.toMatchObject({ ok: true });
    });

    // The engine's rule reads a condo as a home. The shared answer reads the condo of a property manager as a
    // business, and it would have refused the same type saved on the account. So the type the lookup names is
    // asked of the shared answer's own rule, with this account.
    describe('the resolved property, by the shared answer', () => {
      const condoLookup = () => jest.fn(async () => ({ enriched: { homeSqFt: 2200, stories: 1, propertyType: 'condo_ground', aiConfidence: 85 } }));

      test('asks about the very type the engine prices, on the handle of the caller, after the lookup', async () => {
        const engine = jest.spyOn(pricingEngine, 'generateEstimate');
        const db = refreshable();
        const propertyLookup = condoLookup();
        try {
          expectPriced(await strict({ db, propertyLookup }));
          expect(resolvedBlocker).toHaveBeenCalledTimes(1);
          expect(resolvedBlocker).toHaveBeenCalledWith(db, customer.id, 'condo_ground');
          expect(engine.mock.calls.length).toBeGreaterThan(0);
          expect(engine.mock.calls.every(([input]) => input.propertyType === 'condo_ground')).toBe(true);
          expect(propertyLookup.mock.invocationCallOrder[0]).toBeLessThan(resolvedBlocker.mock.invocationCallOrder[0]);
        } finally {
          engine.mockRestore();
        }
      });

      test.each(['commercial', 'not_live'])('a type it blocks (%s) is refused with that reason, before the settings are loaded and the engine prices', async (reason) => {
        resolvedBlocker.mockResolvedValue(reason);
        const engine = jest.spyOn(pricingEngine, 'generateEstimate');
        try {
          await expect(strict({ propertyLookup: condoLookup() })).rejects.toMatchObject({ code: 'PLAN_START_BLOCKED', blocker: reason });
          expect(ownSettings).not.toHaveBeenCalled();
          expect(engine).not.toHaveBeenCalled();
        } finally {
          engine.mockRestore();
        }
      });

      test('a failed read of it throws as it is, never a price', async () => {
        resolvedBlocker.mockRejectedValue(new Error('customers read down'));
        await expect(strict({ propertyLookup: condoLookup() })).rejects.toThrow('customers read down');
        expect(ownSettings).not.toHaveBeenCalled();
      });

      test('the default does not ask it', async () => {
        resolvedBlocker.mockResolvedValue('commercial');
        expectPriced(await price({ propertyLookup: condoLookup() }));
        expect(resolvedBlocker).not.toHaveBeenCalled();
      });
    });

    test('the default asks no shared answer, and prices pest control beside a lawn plan as before', async () => {
      blocker.mockResolvedValue('has_plan');
      const result = await price({ db: Object.assign(activePlanDb(customer.id, ['Lawn Care']), { schema: { hasTable: async () => false } }) });
      expect(blocker).not.toHaveBeenCalled();
      expect(result.currentServices).toEqual(['Lawn Care']);
      expectPriced(result);
    });

    // The first read of the qualifying services is the account row (is this a plan member).
    test('a failed read of the qualifying services: the default reads it as "none" and prices, strict withholds the price', async () => {
      const firstCustomersReadFails = () => {
        const base = refreshable();
        let reads = 0;
        return Object.assign((table) => {
          if (table === 'customers') {
            reads += 1;
            if (reads === 1) throw new Error('customers read down');
          }
          return base(table);
        }, { schema: base.schema });
      };
      expectPriced(await price({ db: firstCustomersReadFails() }));
      const withheld = await strict({ db: firstCustomersReadFails() });
      expect(withheld).toMatchObject({ ok: false, code: 'PRICING_UNAVAILABLE', options: [] });
      expect(blocker).not.toHaveBeenCalled();
    });
  });

  describe('pest control only', () => {
    test.each([
      ['lawn care', 'I am interested in adding lawn care'],
      ['pest control with mosquito', 'I am interested in adding pest control and mosquito service'],
    ])('a strict request for %s is a mistake of the caller, refused before any read of the account, lookup or load of the settings', async (_label, prompt) => {
      const propertyLookup = jest.fn(async () => ({ enriched: { homeSqFt: 2200 } }));
      await expect(strict({ prompt, propertyLookup })).rejects.toThrow('strictPriceSettings prices pest control only');
      expect(blocker).not.toHaveBeenCalled();
      expect(propertyLookup).not.toHaveBeenCalled();
      expect(ownSettings).not.toHaveBeenCalled();
    });

    test('the same request without strict is priced', async () => {
      const result = await price({ prompt: 'I am interested in adding pest control and mosquito service' });
      expect(result.options.length).toBeGreaterThan(0);
    });
  });

  // The default shares the bridge's cache and answers a failed refresh with what the engine had. Strict hands
  // its engine calls to the bridge, which runs them inside a refresh of its own. The pricer asks nothing else
  // of the cache.
  describe('the settings, loaded for this call', () => {
    let engine;
    let priceForReal;
    beforeEach(() => {
      priceForReal = pricingEngine.generateEstimate;
      engine = jest.spyOn(pricingEngine, 'generateEstimate');
    });
    afterEach(() => { engine.mockRestore(); });

    test('default: a refresh that is due and fails still prices, from the values the engine had, and never asks the bridge for settings of its own', async () => {
      needsSync.mockReturnValue(true);
      sync.mockResolvedValue(false);
      expectPriced(await price());
      expect(sync).toHaveBeenCalledTimes(1);
      expect(ownSettings).not.toHaveBeenCalled();
    });

    test('default: settings that read fresh are not loaded again', async () => {
      expectPriced(await price());
      expect(sync).not.toHaveBeenCalled();
    });

    test.each([['read fresh', false], ['are due', true]])('strict: hands the bridge its engine calls, once, and asks nothing of the shared settings, also when they %s', async (_label, due) => {
      needsSync.mockReturnValue(due);
      expectPriced(await strict());
      expect(ownSettings).toHaveBeenCalledTimes(1);
      expect(ownSettings.mock.calls[0]).toHaveLength(1);
      expect(typeof ownSettings.mock.calls[0][0]).toBe('function');
      expect(needsSync).not.toHaveBeenCalled();
      expect(sync).not.toHaveBeenCalled();
    });

    // The bridge calls the function it was handed between its refresh and the next one in its queue. So every
    // engine call of the request must be in that function, and it must answer at once, not with a promise.
    test("strict: every engine call of the request runs inside the bridge's operation, and the function answers at once", async () => {
      const order = [];
      ownSettings.mockImplementation(async (priceOptions) => {
        order.push('refreshed');
        const value = priceOptions();
        order.push('priced');
        expect(value).toMatchObject({ options: expect.any(Array) });
        return { priced: true, value };
      });
      engine.mockImplementation((...args) => { order.push('engine'); return priceForReal(...args); });
      expectPriced(await strict());
      expect(order[0]).toBe('refreshed');
      expect(order[order.length - 1]).toBe('priced');
      expect(order.slice(1, -1).length).toBeGreaterThan(0);
      expect(order.slice(1, -1).every((step) => step === 'engine')).toBe(true);
    });

    test('strict: the answer is what the bridge returned; the engine does not run outside its operation', async () => {
      ownSettings.mockResolvedValue({ priced: true, value: { options: [], engineResults: new Map(), currentMonthly: 0 } });
      await expect(strict()).resolves.toMatchObject({ ok: true, options: [] });
      expect(engine).not.toHaveBeenCalled();
    });

    test.each([
      ['not_loaded', 'live price settings could not be loaded'],
      ['edited', 'the price settings were edited while they were loaded'],
      ['rows', 'the pest price settings are not complete in their rows'],
    ])('strict: a refusal of the bridge (%s) throws with its reason, never a price', async (reason, message) => {
      ownSettings.mockResolvedValue({ priced: false, reason });
      await expect(strict()).rejects.toMatchObject({ ...UNAVAILABLE, message });
      expect(engine).not.toHaveBeenCalled();
      // The default prices from what the engine holds, and does not ask.
      expectPriced(await price());
      expect(ownSettings).toHaveBeenCalledTimes(1);
    });

    test.each([
      ['nothing', null],
      ['an empty answer', {}],
      ['a value with no clear yes', { priced: 'yes', value: { options: [{ id: 'x', serviceKey: 'pest_control', monthly: 1 }], engineResults: new Map(), currentMonthly: 0 } }],
      ['a refusal with a reason it does not know', { priced: false, reason: 'other' }],
    ])('strict: %s from the bridge is refused, never a price', async (_label, answer) => {
      ownSettings.mockResolvedValue(answer);
      await expect(strict()).rejects.toMatchObject(UNAVAILABLE);
    });

    test('strict: what the bridge throws is thrown as it is', async () => {
      ownSettings.mockRejectedValue(new Error('pool is down'));
      await expect(strict()).rejects.toThrow('pool is down');
    });
  });

  // With nobody watching, a price the engine marked for a hand check must not go out as a price. The test is
  // the one the plan-start mint refuses on (engineResultNeedsReview). The default returns the option, marked,
  // for a card a person reads.
  describe('a price the engine marked for a hand check', () => {
    const CAGE_GATE = 'GATE_CAGE_TWO_SIZES';
    let priorGate;
    beforeEach(() => { priorGate = process.env[CAGE_GATE]; });
    afterEach(() => {
      if (priorGate === undefined) delete process.env[CAGE_GATE];
      else process.env[CAGE_GATE] = priorGate;
    });
    const cageLookup = (cage) => async () => ({
      enriched: { homeSqFt: 2200, lotSqFt: 8000, stories: 1, pool: 'YES', poolSource: 'county', poolCage: 'YES', ...cage },
      propertyRecord: {},
    });

    test('the real engine holds an oversized or unmeasured pool cage: strict returns no option, default returns it marked; measured Large prices cleanly', async () => {
      delete process.env[CAGE_GATE];
      const heldOversized = cageLookup({ poolCageSize: 'OVERSIZED' });
      const plain = cageLookup({ poolCageSize: 'MEDIUM' });
      const marked = await price({ propertyLookup: heldOversized });
      expectPriced(marked);
      expect(marked.options[0].manualReview).toBe(true);
      const withheld = await strict({ propertyLookup: heldOversized });
      expect(withheld).toMatchObject({ ok: true, options: [] });
      // Measured Medium and Large cages price cleanly under strict settings (2026-12-15 ruling).
      expectPriced(await strict({ propertyLookup: plain }));
      process.env[CAGE_GATE] = 'true';
      expectPriced(await strict({ propertyLookup: cageLookup({ poolCageSize: 'LARGE', poolCageLegacySize: 'OVERSIZED' }) }));
      // Conflicting saved Oversized seed with older 500 sf evidence AND conflicting saved Medium seed with
      // stale 1,200 sf evidence MUST both be withheld under strict settings (gate on), and rollback with
      // saved Large + 1,200 sf evidence MUST reconstruct to oversized and withhold (gate off).
      const conflictingOversized = {
        homeSqFt: 2200, lotSqFt: 8000, stories: 1, storiesSource: 'lookup',
        features: { poolCage: true, poolCageSize: 'oversized' },
        cageEvidence: { poolCageSqft: 500 },
      };
      const conflictingMedium = {
        homeSqFt: 2200, lotSqFt: 8000, stories: 1, storiesSource: 'lookup',
        features: { poolCage: true, poolCageSize: 'medium' },
        cageEvidence: { poolCageSqft: 1200 },
      };
      expect(await strict({ propertyLookup: async () => null, propertySeed: conflictingOversized }))
        .toMatchObject({ ok: true, options: [] });
      expect(await strict({ propertyLookup: async () => null, propertySeed: conflictingMedium }))
        .toMatchObject({ ok: true, options: [] });
      // Inferred lookup cage size (poolCageSizeInferred: true) also withholds under strict settings.
      expect(await strict({
        propertyLookup: cageLookup({ poolCageSize: 'MEDIUM', poolCageSizeInferred: true, poolCageLegacySize: 'MEDIUM', poolCageSqft: null }),
      })).toMatchObject({ ok: true, options: [] });
      delete process.env[CAGE_GATE];
      const rollbackSavedLarge = {
        homeSqFt: 2200, lotSqFt: 8000, stories: 1, storiesSource: 'lookup',
        features: { poolCage: true, poolCageSize: 'large' },
        cageEvidence: { poolCageSqft: 1200, poolCageLegacySize: 'OVERSIZED' },
      };
      expect(await strict({ propertyLookup: async () => null, propertySeed: rollbackSavedLarge }))
        .toMatchObject({ ok: true, options: [] });
    });

    test('the real engine marks a home whose story count is not known: strict returns no option, the default returns it marked', async () => {
      const propertyLookup = async () => ({ enriched: { homeSqFt: 2200 } });
      const marked = await price({ propertyLookup });
      expectPriced(marked);
      expect(marked.options.every((option) => option.manualReview === true)).toBe(true);
      expect(await strict({ propertyLookup })).toMatchObject({ ok: true, options: [] });
    });

    // The estimate seed carries its own hold: the estimate it came from needed field verification. The seed can
    // still fill sizes that give a clean engine result, and the plan-start mint refuses such a price.
    describe('by the estimate seed the price was made from', () => {
      // The seed gives the engine the property type here; the sizes come from the lookup.
      const seed = (extra = {}) => ({ propertyType: 'townhome_end', ...extra });
      const restart = require('../services/cancellation-resolution/restart');
      let engine;
      beforeEach(() => { engine = jest.spyOn(pricingEngine, 'generateEstimate'); });
      afterEach(() => { engine.mockRestore(); });
      // Every engine call priced the seed's type, and no result carries a review marker.
      const expectCleanEngineResultsFromTheSeed = () => {
        expect(engine.mock.calls.length).toBeGreaterThan(0);
        expect(engine.mock.calls.every(([input]) => input.propertyType === 'townhome_end')).toBe(true);
        expect(engine.mock.results.every((result) => restart.engineResultNeedsReview(result.value) === false)).toBe(true);
      };

      test('a seed that needs field verification: strict returns no option though the engine result is clean, the default prices', async () => {
        expectPriced(await strict({ propertySeed: seed() }));
        expectCleanEngineResultsFromTheSeed();
        engine.mockClear();
        expect(await strict({ propertySeed: seed({ requiresFieldVerification: true }) })).toMatchObject({ ok: true, options: [] });
        // As clean as the result above: the seed alone refused the price.
        expectCleanEngineResultsFromTheSeed();
        expectPriced(await price({ propertySeed: seed({ requiresFieldVerification: true }) }));
      });

      test.each([
        ['a mark that is not exactly true', { requiresFieldVerification: 'yes' }],
        ['a tree count of unknown provenance, which holds a Tree & Shrub price only', { zeroTreeCountAmbiguous: true }],
      ])('%s does not hold a pest price', async (_label, extra) => {
        expectPriced(await strict({ propertySeed: seed(extra) }));
      });
    });

    describe('by each kind of marker', () => {
      let engine;
      let priceForReal;
      beforeEach(() => {
        priceForReal = pricingEngine.generateEstimate;
        engine = jest.spyOn(pricingEngine, 'generateEstimate');
      });
      afterEach(() => { engine.mockRestore(); });
      const onEveryLine = (change) => (estimate) => ({ ...estimate, lineItems: estimate.lineItems.map((line) => ({ ...line, ...change })) });

      test.each([
        ['asks for field verification', (estimate) => ({ ...estimate, fieldVerify: ['pool_cage'] })],
        ['has a line that requires manual review', onEveryLine({ requiresManualReview: true })],
        ['has a line graded low confidence', onEveryLine({ pricingConfidence: 'low' })],
        ['has a line priced from a footprint the engine guessed', onEveryLine({ footprintWasDefaulted: true })],
      ])("an engine result that %s: strict returns no option, from the bridge's operation as any price", async (_label, mark) => {
        expectPriced(await strict());
        ownSettings.mockClear();
        engine.mockImplementation((...args) => mark(priceForReal(...args)));
        expect(await strict()).toMatchObject({ ok: true, options: [] });
        expect(ownSettings).toHaveBeenCalledTimes(1);
        expectPriced(await price());
      });
    });
  });
});
