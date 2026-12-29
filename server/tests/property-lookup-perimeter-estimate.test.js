/**
 * Estimated termite measurements on the enriched profile.
 *
 * The estimator's Perimeter LF / attic / slab autofill (EstimateToolViewV2
 * doLookup) reads estimated* keys from the enriched profile, but
 * buildEnrichedProfile never returned them — so the combined lookup left
 * the Termite Measurements boxes empty. The profile now derives:
 *
 *  - estimatedPerimeterLF: the same 4·√area·layout formula the pricing
 *    engine applies for termite bait and the trenching "estimate from
 *    footprint" checkbox (layout 1.35 for MODERATE/COMPLEX landscape
 *    complexity, 1.25 otherwise), from the ground-floor footprint.
 *  - estimatedAtticSqFt / estimatedSlabSqFt: ≈ the ground-floor footprint.
 *
 * The estimated* naming (matching estimatedTurfSf / estimatedBedAreaSf) is
 * load-bearing: translateV2CallToV1Input forwards profile perimeterLF /
 * atticSqFt / slabSqFt (and their aliases) as AUTHORITATIVE property
 * measurements, which would let headless pricing flows bypass the
 * quote-required gates for trenching/pre-slab. These estimates must reach
 * pricing only via the operator-visible, editable boxes — pinned below.
 */

jest.mock('../services/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));

const {
  buildEnrichedProfile,
  translateV2CallToV1Input,
} = require('../routes/property-lookup-v2');

const expectedPerim = (footprint, factor) => Math.round(4 * Math.sqrt(footprint) * factor);

describe('enriched profile addressVerdict (codex #4667 r25 P1)', () => {
  const { countyRecordVouchesTypedNumber } = require('../routes/property-lookup-v2')._private;
  const county = { squareFootage: 1623, stories: 1, _source: 'county', _parcel: { parcelId: 'P-1' } };

  test('county_record only when the record\'s situs number agrees with the typed one', () => {
    const vouched = buildEnrichedProfile({ ...county, addressLine1: '1260 Example St' }, null, 27.4, -82.4, null, null, '1260 Example St, Parrish, FL 34219');
    expect(vouched.addressVerdict).toBe('county_record');
    expect(countyRecordVouchesTypedNumber('1260 Example St', { ...county, _parcel: { parcelId: 'P-1', situsAddress: '1260 EXAMPLE ST' } })).toBe(true);
  });

  test('a parcel id with no parseable situs number is not a vouch — unanswered, and it needs the audit', () => {
    const bare = buildEnrichedProfile(county, null, 27.4, -82.4, null, null, '1260 Example St, Parrish, FL 34219');
    expect(bare.addressVerdict).toBe('unanswered');
    expect(countyRecordVouchesTypedNumber('1260 Example St', county)).toBe(false);
    expect(countyRecordVouchesTypedNumber('Example St', { ...county, addressLine1: '1260 Example St' })).toBe(false);
    expect(countyRecordVouchesTypedNumber('1260 Example St', { ...county, addressLine1: '1250 Example St' })).toBe(false);
    // Same number on ANOTHER street or in another ZIP is no vouch (codex r43 P1).
    expect(countyRecordVouchesTypedNumber('1260 Example St', { ...county, addressLine1: '1260 Other Ave' })).toBe(false);
    expect(countyRecordVouchesTypedNumber('1260 Example St, Parrish, FL 34219', { ...county, addressLine1: '1260 Example St', zipCode: '34221' })).toBe(false);
    expect(countyRecordVouchesTypedNumber('1260 Example St, Parrish, FL 34219', { ...county, addressLine1: '1260 EXAMPLE STREET', zipCode: '34219' })).toBe(true);
    // An explicit city / state mismatch is no vouch either (pre-push audit after r50).
    expect(countyRecordVouchesTypedNumber('1260 Example St, Parrish, FL', { ...county, addressLine1: '1260 Example St', city: 'Sarasota' })).toBe(false);
    expect(countyRecordVouchesTypedNumber('1260 Example St, Parrish, FL', { ...county, addressLine1: '1260 Example St', city: 'Parrish', state: 'GA' })).toBe(false);
    expect(countyRecordVouchesTypedNumber('1260 Example St, Parrish, FL', { ...county, addressLine1: '1260 Example St', city: 'PARRISH', state: 'fl' })).toBe(true);
    expect(countyRecordVouchesTypedNumber('1260 Example St', { squareFootage: 1623 })).toBe(false);
  });

  // County records write name words short ("EXAMPLE PT DR"). While the
  // wizard's gate is on, the shared street key reads that as the typed
  // "Example Point Dr" (lead-address-unverified.js streetKeyNoUnit).
  test('a county record with a name word written short vouches for the typed full word only while GATE_WIZARD_SUPERSEDES_FORM_DRAFT is on', () => {
    const GATE = 'GATE_WIZARD_SUPERSEDES_FORM_DRAFT';
    const before = process.env[GATE];
    const typed = '1260 Example Point Dr, Parrish, FL 34219';
    const record = { ...county, addressLine1: '1260 EXAMPLE PT DR', zipCode: '34219' };
    try {
      delete process.env[GATE];
      expect(countyRecordVouchesTypedNumber(typed, record)).toBe(false);
      process.env[GATE] = 'true';
      expect(countyRecordVouchesTypedNumber(typed, record)).toBe(true);
      // Another word, or another number, is still no vouch.
      expect(countyRecordVouchesTypedNumber(typed, { ...record, addressLine1: '1260 EXAMPLE PORT DR' })).toBe(false);
      expect(countyRecordVouchesTypedNumber(typed, { ...record, addressLine1: '1250 EXAMPLE PT DR' })).toBe(false);
    } finally {
      if (before === undefined) delete process.env[GATE];
      else process.env[GATE] = before;
    }
  });

  test('an audited profile reads audited whatever the record says', () => {
    const audited = buildEnrichedProfile(county, null, 27.4, -82.4, null, { county: 'Sample', hasExactMatch: false }, '1260 Example St');
    expect(audited.addressVerdict).toBe('audited');
  });
});

describe('enriched profile estimatedPerimeterLF', () => {
  test('derives perimeter from footprint with the MODERATE/COMPLEX 1.35 layout factor', () => {
    const profile = buildEnrichedProfile(
      { squareFootage: 1623, stories: 1 },
      { landscapeComplexity: 'MODERATE' },
      27.4, -82.4, null,
    );
    expect(profile.footprint).toBe(1623);
    expect(profile.estimatedPerimeterLF).toBe(expectedPerim(1623, 1.35));
  });

  test('uses the ground-floor footprint (living area / stories) for multi-story homes', () => {
    const profile = buildEnrichedProfile(
      { squareFootage: 3000, stories: 2 },
      { landscapeComplexity: 'COMPLEX' },
      27.4, -82.4, null,
    );
    expect(profile.footprint).toBe(1500);
    expect(profile.estimatedPerimeterLF).toBe(expectedPerim(1500, 1.35));
  });

  test('SIMPLE complexity uses the 1.25 layout factor', () => {
    const profile = buildEnrichedProfile(
      { squareFootage: 1600, stories: 1 },
      { landscapeComplexity: 'SIMPLE' },
      27.4, -82.4, null,
    );
    expect(profile.estimatedPerimeterLF).toBe(expectedPerim(1600, 1.25));
  });

  test('missing landscape complexity defaults to MODERATE (1.35), matching the profile default', () => {
    const profile = buildEnrichedProfile(
      { squareFootage: 1600, stories: 1 },
      {},
      27.4, -82.4, null,
    );
    expect(profile.landscapeComplexity).toBe('MODERATE');
    expect(profile.estimatedPerimeterLF).toBe(expectedPerim(1600, 1.35));
  });

  test('no square footage → null estimate', () => {
    const profile = buildEnrichedProfile(null, {}, 27.4, -82.4, null);
    expect(profile.footprint).toBe(0);
    expect(profile.estimatedPerimeterLF).toBeNull();
  });
});

describe('enriched profile attic / slab estimates', () => {
  test('attic and slab default to the ground-floor footprint', () => {
    const profile = buildEnrichedProfile(
      { squareFootage: 3000, stories: 2 },
      {},
      27.4, -82.4, null,
    );
    expect(profile.estimatedAtticSqFt).toBe(1500);
    expect(profile.estimatedSlabSqFt).toBe(1500);
  });

  test('no square footage → null attic/slab estimates', () => {
    const profile = buildEnrichedProfile(null, {}, 27.4, -82.4, null);
    expect(profile.estimatedAtticSqFt).toBeNull();
    expect(profile.estimatedSlabSqFt).toBeNull();
  });
});

describe('estimates never become authoritative pricing measurements (Codex P2s, PR #2283)', () => {
  const enriched = () => buildEnrichedProfile(
    { squareFootage: 1623, stories: 1 },
    { landscapeComplexity: 'SIMPLE' },
    27.4, -82.4, null,
  );

  test('profile does not carry measurement-shaped keys the v1 adapter forwards', () => {
    const profile = enriched();
    for (const key of [
      'perimeterLF', 'perimeterLf', 'perimeter', 'perimeterSource',
      'atticSqFt', 'atticAreaSqFt', 'rawWoodSqFt', 'woodTreatmentSqFt',
      'slabSqFt', 'foundationSqFt', 'buildingSlabSqFt', 'newConstructionSlabSqFt',
    ]) {
      expect(profile[key]).toBeUndefined();
    }
  });

  test('headless trenching pricing from the raw enriched profile gets no phantom measured perimeter', () => {
    const v1Input = translateV2CallToV1Input(enriched(), ['TRENCHING'], {});
    expect(v1Input.perimeterLF).toBeUndefined();
    expect(v1Input.perimeterSource).toBeNull();
    expect(v1Input.services.trenching.measurements.perimeterLF).toBeUndefined();
  });

  test('headless pre-slab / Bora-Care pricing from the raw enriched profile gets no phantom sqft', () => {
    const v1Input = translateV2CallToV1Input(enriched(), ['PRESLAB', 'BORACARE'], {});
    expect(v1Input.slabSqFt).toBeUndefined();
    expect(v1Input.atticSqFt).toBeUndefined();
    expect(v1Input.services.preSlabTermiticide.slabSqFt).toBeUndefined();
    expect(v1Input.services.preSlabTermiticide.measurements.slabSqFt).toBeUndefined();
    expect(v1Input.services.boraCare.atticSqFt).toBeUndefined();
    expect(v1Input.services.boraCare.measurements.atticSqFt).toBeUndefined();
  });

  test('explicit operator overrides still flow through options untouched', () => {
    const v1Input = translateV2CallToV1Input(enriched(), ['TRENCHING', 'PRESLAB'], {
      trenchingPerimeterLF: 210,
      preslabSqft: 1700,
    });
    expect(v1Input.services.trenching.measurements.perimeterLF).toBe(210);
    expect(v1Input.services.preSlabTermiticide.slabSqFt).toBe(1700);
  });
});

// What the estimate page posts after a lookup filled the hidden Perimeter LF (trenching) box: the box rides profile.perimeterLF.
describe('termite bait does not count on a lookup\'s own perimeter estimate', () => {
  const { generateEstimate } = require('../services/pricing-engine');
  const line = (service, options = {}, profile = {}) => generateEstimate(translateV2CallToV1Input(
    { homeSqFt: 1677, stories: 1, lotSqFt: 9000, propertyType: 'Single Family', footprint: 1677, perimeterLF: 205, ...profile },
    ['TERMITE_BAIT', 'TRENCHING', 'PEST'],
    { termiteBaitSystem: 'trelona', trenchingPerimeterLF: 205, trenchingPerimeterEstimated: true, ...options },
  )).lineItems.find((l) => l.service === service);
  const bait = (options, profile) => line('termite_bait', options, profile);

  test('the footprint and layout on the quote set the length', () => {
    expect(bait()).toMatchObject({ perimeter: 205, perimeterSource: 'computed_from_footprint' });
    expect(bait({ termiteFootprintSqFt: 2600 })).toMatchObject({ perimeter: 255, stations: 14 });
    expect(bait({ termiteFootprintSqFt: 2600, termiteBaitComplexity: 'complex' })).toMatchObject({ perimeter: 275, stations: 15 });
  });

  test('a box staff typed still counts, and so does a quote saved before this', () => {
    for (const trenchingPerimeterEstimated of [false, undefined]) {
      expect(bait({ termiteFootprintSqFt: 2600, trenchingPerimeterEstimated })).toMatchObject({ perimeter: 205, perimeterSource: 'property_perimeter' });
    }
  });

  test('a length typed for the bait still wins', () => {
    expect(bait({ termitePerimeterLF: 180 })).toMatchObject({ perimeter: 180, perimeterSource: 'manual_override' });
  });

  test('trenching and pest price the same either way', () => {
    for (const service of ['trenching', 'pest_control']) {
      expect(line(service)).toBeTruthy();
      expect(line(service, { termiteFootprintSqFt: 2600 })).toEqual(line(service, { termiteFootprintSqFt: 2600, trenchingPerimeterEstimated: false }));
    }
  });
});

describe('_observed propertyType provenance (codex #3367 PR r10)', () => {
  test('a provider UNKNOWN placeholder is not an observation', () => {
    const observedBit = (rc) => buildEnrichedProfile(rc, {}, 27.4, -82.4)._observed.propertyType;
    expect(observedBit({ propertyType: 'UNKNOWN', squareFootage: 1600 })).toBe(false);
    expect(observedBit({ propertyType: 'Condominium', squareFootage: 1600 })).toBe(true);
    expect(observedBit({ squareFootage: 1600 })).toBe(false);
  });
});

describe('resolveCalculateQualifyingEvidence (codex #3591 r16 P1 → r34 P1)', () => {
  const { resolveCalculateQualifyingEvidence } = require('../routes/property-lookup-v2');
  const empty = { priorQualifyingServices: [], setupWaiverPriorQualifyingServices: [], recurringCustomer: false };
  test('no matched customer → no evidence; a matched customer → the shared resolver\'s lists (server-derived, client list ignored)', async () => {
    const resolver = jest.fn(async (id) => (id === 'c1'
      ? { tierKeys: ['lawn_care', 'rodent_bait'], setupWaiverKeys: ['lawn_care', 'rodent_bait', 'pest_control'], recurringCustomer: true }
      : { tierKeys: [], setupWaiverKeys: [], recurringCustomer: false }));
    expect(await resolveCalculateQualifyingEvidence({}, resolver)).toEqual(empty);
    expect(resolver).not.toHaveBeenCalled();
    expect(await resolveCalculateQualifyingEvidence({ existingCustomerId: 'c1', priorQualifyingServices: ['pest_control'] }, resolver))
      .toEqual({
        priorQualifyingServices: ['lawn_care', 'rodent_bait'],
        setupWaiverPriorQualifyingServices: ['lawn_care', 'rodent_bait', 'pest_control'],
        recurringCustomer: true,
        groupedEstimate: false,
        perPropertyStreetScope: null,
      });
    expect(resolver).toHaveBeenCalledWith('c1', { address: null, groupedEstimate: false });
  });
  test('the quoted address and group anchor reach the resolver exactly as the save body carries them (tier per property, waiver account-wide)', async () => {
    const streetScope = { estimateStreet: '12 second st', customerPrimaryStreet: '4 first st' };
    const resolver = jest.fn(async () => ({
      tierKeys: [], setupWaiverKeys: ['pest_control'], groupedEstimate: true, perPropertyStreetScope: streetScope,
    }));
    const out = await resolveCalculateQualifyingEvidence({
      existingCustomerId: 'c1', address: ' 12 Second St, Parrish, FL 34219 ', groupWithEstimateId: 'est-anchor',
    }, resolver);
    expect(resolver).toHaveBeenCalledWith('c1', { address: '12 Second St, Parrish, FL 34219', groupedEstimate: true });
    // Property-scoped tier evidence empty, account-wide waiver evidence kept;
    // the property scope rides along so the tick list scopes like the save.
    expect(out).toEqual({
      priorQualifyingServices: [],
      setupWaiverPriorQualifyingServices: ['pest_control'],
      recurringCustomer: false,
      groupedEstimate: true,
      perPropertyStreetScope: streetScope,
    });
  });
  test('a failing lookup throws (the route refuses retryably instead of previewing a different result than the save)', async () => {
    await expect(resolveCalculateQualifyingEvidence({ existingCustomerId: 'c1' }, async () => { throw new Error('db down'); }))
      .rejects.toThrow('db down');
  });
});
