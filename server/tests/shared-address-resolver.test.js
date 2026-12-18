'use strict';

const {
  sharedAddressResolverMode,
  sharedAddressResolverEnabled,
  sharedAddressResolverLive,
} = require('../config/feature-gates');
const {
  normalizeSwflTown,
  swflCitiesCorroborate,
  isMultiHouseAddress,
  resolveAddressViaCountyGis,
  _private,
} = require('../services/address-validation/shared-resolver');
const { recoverStreetAddress } = require('../services/address-validation/recovery');
const { resolveAddressStatus, STATES, _private: statusPrivate } = require('../services/property-lookup/address-status');
const { dropUnneededCallCards, statesNewAddress } = require('../services/call-triage-flags');

beforeEach(() => {
  _private.memo.clear();
  _private.inFlight.clear();
  statusPrivate.memo.clear();
  statusPrivate.inFlight.clear();
});

describe('GATE_SHARED_ADDRESS_RESOLVER readers', () => {
  test('defaults off and accepts only off | shadow | live', () => {
    expect(sharedAddressResolverMode({})).toBe('off');
    expect(sharedAddressResolverEnabled({})).toBe(false);
    expect(sharedAddressResolverLive({})).toBe(false);
    expect(sharedAddressResolverMode({ GATE_SHARED_ADDRESS_RESOLVER: 'true' })).toBe('off');
    expect(sharedAddressResolverMode({ GATE_SHARED_ADDRESS_RESOLVER: 'shadow' })).toBe('shadow');
    expect(sharedAddressResolverEnabled({ GATE_SHARED_ADDRESS_RESOLVER: 'shadow' })).toBe(true);
    expect(sharedAddressResolverLive({ GATE_SHARED_ADDRESS_RESOLVER: 'shadow' })).toBe(false);
    expect(sharedAddressResolverMode({ GATE_SHARED_ADDRESS_RESOLVER: 'live' })).toBe('live');
    expect(sharedAddressResolverLive({ GATE_SHARED_ADDRESS_RESOLVER: 'live' })).toBe(true);
  });
});

describe('SWFL town normalization & ZIP-scoped postal-city corroboration', () => {
  test('normalizes unambiguous mishearings/typos and never maps real town Brandon to Bradenton', () => {
    expect(normalizeSwflTown('Paris')).toBe('parrish');
    expect(normalizeSwflTown('Bradinton')).toBe('bradenton');
    expect(normalizeSwflTown('Brandon')).toBe('brandon');
    expect(swflCitiesCorroborate('Brandon', 'Bradenton', '34211')).toBe(false);
  });

  test('corroborates aliases strictly via shared zip-to-city registry (34212 Lakewood Ranch yes, 34219 Bradenton no, 34205 Lakewood Ranch no)', () => {
    expect(swflCitiesCorroborate('Lakewood Ranch', 'Bradenton', '34211')).toBe(true);
    expect(swflCitiesCorroborate('Lakewood Ranch', 'Bradenton', '34212')).toBe(true);
    expect(swflCitiesCorroborate('Lakewood Ranch', 'Sarasota', '34240')).toBe(true);
    expect(swflCitiesCorroborate('Lakewood Ranch', 'Bradenton', '34205')).toBe(false);
    expect(swflCitiesCorroborate('Bradenton', 'Parrish', '34219')).toBe(false);
    expect(swflCitiesCorroborate('Paris', 'Parrish', '34219')).toBe(true);
    expect(swflCitiesCorroborate('Venice', 'Bradenton', '34205')).toBe(false);
    // Excluded Punta Gorda NEVER corroborates with Port Charlotte on shared ZIPs 33980/33982/33983
    expect(swflCitiesCorroborate('Punta Gorda', 'Port Charlotte', '33980')).toBe(false);
    expect(swflCitiesCorroborate('Punta Gorda', 'Babcock Ranch', '33982')).toBe(false);
  });
});

describe('resolveAddressViaCountyGis safety contract', () => {
  const sampleParcel = {
    parcelId: 'P-1',
    county: 'Manatee',
    situsAddress: '11743 SAMPLE RINA CV',
    situsCity: 'BRADENTON',
    situsZip: '34211',
  };

  test('resolves exact unique new-build parcel when ZIP/city corroborates and passes strictTruncated', async () => {
    let seenOpts = null;
    const out = await resolveAddressViaCountyGis({
      street: '11743 Sample Rina Cv',
      city: 'Lakewood Ranch',
      state: 'FL',
      zip: '34211',
      lookupParcels: async (_c, _q, opts) => { seenOpts = opts; return [sampleParcel]; },
    });
    expect(seenOpts.strictTruncated).toBe(true);
    expect(out.status).toBe('resolved');
    expect(out.matchType).toBe('exact_county_parcel');
    expect(out.resolved.street_line_1).toBe('11743 SAMPLE RINA CV');
  });

  test('fails closed on ANY county error, timeout, or truncation', async () => {
    const out = await resolveAddressViaCountyGis({
      street: '11743 Sample Rina Cv',
      city: 'Lakewood Ranch',
      state: 'FL',
      zip: '34202',
      lookupParcels: async (county) => {
        if (county === 'Sarasota') throw new Error('Sarasota address GIS truncated');
        return [sampleParcel];
      },
    });
    expect(out.status).toBe('county_error');
    expect(out.resolved).toBeNull();
  });

  test('rejects bare street, multi-house strings, direction/suffix omissions, Punta Gorda, and unsupported counties', async () => {
    expect(isMultiHouseAddress('5723 and 5725 Sample Ave')).toBe(true);
    expect((await resolveAddressViaCountyGis({ street: '5723 and 5725 Sample Ave', city: 'Bradenton', zip: '34207', lookupParcels: async () => [sampleParcel] })).status).toBe('not_eligible');
    expect((await resolveAddressViaCountyGis({ street: '11743 Sample Rina Cv', lookupParcels: async () => [sampleParcel] })).status).toBe('no_locality_corroboration');
    expect((await resolveAddressViaCountyGis({ street: '100 Sample Ave', city: 'Punta Gorda', zip: '33950', lookupParcels: async () => [] })).status).toBe('excluded_locality');
    expect((await resolveAddressViaCountyGis({ street: '100 Sample Ave', city: 'Port Charlotte', zip: '33952', lookupParcels: async () => [] })).status).toBe('unsupported_county');

    // Missing street suffix ('100 Sample') MUST NOT match '100 SAMPLE AVE'
    const missingSuffix = await resolveAddressViaCountyGis({
      street: '100 Sample',
      city: 'Bradenton',
      zip: '34208',
      lookupParcels: async () => [{ parcelId: 'P-SUF', county: 'Manatee', situsAddress: '100 SAMPLE AVE', situsCity: 'BRADENTON', situsZip: '34208' }],
    });
    expect(missingSuffix.status).toBe('not_found');

    // City-only query MUST NOT resolve against a parcel with missing city (e.g. non-delivery ZIP 34249)
    const emptyParcelCity = await resolveAddressViaCountyGis({
      street: '100 Sample Ave',
      city: 'Venice',
      lookupParcels: async () => [{ parcelId: 'P-NOCITY', county: 'Sarasota', situsAddress: '100 SAMPLE AVE', situsCity: '', situsZip: '34249' }],
    });
    expect(emptyParcelCity.status).toBe('not_found');

    // Positional directional guard: '100 N Sample St' MUST NOT match '100 Sample St N'
    const swappedDir = await resolveAddressViaCountyGis({
      street: '100 N Sample St',
      city: 'Bradenton',
      zip: '34208',
      lookupParcels: async () => [{ parcelId: 'P-DIR', county: 'Manatee', situsAddress: '100 SAMPLE ST N', situsCity: 'BRADENTON', situsZip: '34208' }],
    });
    expect(swappedDir.status).toBe('not_found');

    // Single multi-unit parcel (residentialUnits > 1) with no unit supplied -> holds as unit_missing
    const multiUnitBuilding = await resolveAddressViaCountyGis({
      street: '500 Sample Plaza Dr',
      city: 'Bradenton',
      zip: '34208',
      lookupParcels: async () => [{
        parcelId: 'P-MU', county: 'Manatee', situsAddress: '500 SAMPLE PLAZA DR', situsCity: 'BRADENTON', situsZip: '34208', residentialUnits: 30,
      }],
    });
    expect(multiUnitBuilding.status).toBe('unit_missing');

    // Spoken direction/suffix must be corroborated by parcel (empty parcel direction/suffix must NOT pass)
    const missingDir = await resolveAddressViaCountyGis({
      street: '221 36th St NE',
      city: 'Bradenton',
      zip: '34208',
      lookupParcels: async () => [{ parcelId: 'P-2', county: 'Manatee', situsAddress: '221 36TH ST', situsCity: 'BRADENTON', situsZip: '34208' }],
    });
    expect(missingDir.status).toBe('not_found');
  });

  test('never discards supplied unit, holds mixed master+unit condo stacks, and never collapses distinct parcel IDs', async () => {
    // Supplied unit 4 must NOT match a unitless parcel
    const droppedUnit = await resolveAddressViaCountyGis({
      street: '310 Sample Brook Ln Unit 4',
      city: 'Bradenton',
      zip: '34212',
      lookupParcels: async () => [{ parcelId: 'M-1', county: 'Manatee', situsAddress: '310 SAMPLE BROOK LN', situsCity: 'BRADENTON', situsZip: '34212' }],
    });
    expect(droppedUnit.status).toBe('not_found');

    // Mixed master parcel + unit parcels when caller omitted unit -> holds as unit_missing
    const mixedCondo = await resolveAddressViaCountyGis({
      street: '310 Sample Brook Ln',
      city: 'Bradenton',
      zip: '34212',
      lookupParcels: async () => [
        { parcelId: 'M-1', county: 'Manatee', situsAddress: '310 SAMPLE BROOK LN', situsCity: 'BRADENTON', situsZip: '34212' },
        { parcelId: 'U-1', county: 'Manatee', situsAddress: '310 SAMPLE BROOK LN UNIT 101', situsCity: 'BRADENTON', situsZip: '34212' },
      ],
    });
    expect(mixedCondo.status).toBe('unit_missing');

    // Mixed master parcel + bare trailing unit parcel ('4-B', '10A', 'PH1') -> holds as unit_missing
    const mixedBareCondo = await resolveAddressViaCountyGis({
      street: '310 Sample Brook Ln',
      city: 'Bradenton',
      zip: '34212',
      lookupParcels: async () => [
        { parcelId: 'M-1', county: 'Manatee', situsAddress: '310 SAMPLE BROOK LN', situsCity: 'BRADENTON', situsZip: '34212' },
        { parcelId: 'U-2', county: 'Manatee', situsAddress: '310 SAMPLE BROOK LN 4-B', situsCity: 'BRADENTON', situsZip: '34212' },
      ],
    });
    expect(mixedBareCondo.status).toBe('unit_missing');

    // City-only query MUST require actual county situsCity (not zipToCity inference on a missing situsCity)
    const missingCountyCity = await resolveAddressViaCountyGis({
      street: '100 Sample Ave',
      city: 'Bradenton',
      lookupParcels: async () => [
        { parcelId: 'P-MC', county: 'Manatee', situsAddress: '100 SAMPLE AVE', situsCity: '', situsZip: '34211' },
      ],
    });
    expect(missingCountyCity.status).toBe('not_found');

    // Hyphenated apartment Apt 4-5 MUST NOT collapse to Apt 45
    const hyphenUnit = await resolveAddressViaCountyGis({
      street: '310 Sample Brook Ln',
      unit: 'Apt 4-5',
      city: 'Bradenton',
      zip: '34212',
      lookupParcels: async () => [
        { parcelId: 'U-45', county: 'Manatee', situsAddress: '310 SAMPLE BROOK LN APT 45', situsCity: 'BRADENTON', situsZip: '34212' },
      ],
    });
    expect(hyphenUnit.status).toBe('not_found');

    // Contradictory city + ZIP (Venice + 34211 Bradenton) MUST NOT resolve
    const badCityZip = await resolveAddressViaCountyGis({
      street: '11743 Sample Rina Cv',
      city: 'Venice',
      zip: '34211',
      lookupParcels: async () => [sampleParcel],
    });
    expect(badCityZip.status).toBe('not_found');

    // City-only Sarasota query must check BOTH Sarasota AND Manatee counties (34243 postal city)
    const queriedCounties = [];
    await resolveAddressViaCountyGis({
      street: '100 Sample Oak Dr',
      city: 'Sarasota',
      lookupParcels: async (county) => { queriedCounties.push(county); return []; },
    });
    expect([...new Set(queriedCounties)].sort()).toEqual(['Manatee', 'Sarasota']);

    // Two distinct parcel IDs with same normalized street -> ambiguous
    const twoIds = await resolveAddressViaCountyGis({
      street: '100 Sample Oak Dr',
      city: 'Bradenton',
      zip: '34211',
      lookupParcels: async () => [
        { parcelId: 'A-1', county: 'Manatee', situsAddress: '100 SAMPLE OAK DR', situsCity: 'BRADENTON', situsZip: '34211' },
        { parcelId: 'A-2', county: 'Manatee', situsAddress: '100 SAMPLE OAK DR', situsCity: 'BRADENTON', situsZip: '34211' },
      ],
    });
    expect(twoIds.status).toBe('ambiguous');
  });

  test('returns suggestion_only (never auto-adopts) on single-typo fuzzy street match with real LIKE-filtered query', async () => {
    const roll = [{
      parcelId: 'P-3', county: 'Sarasota', situsAddress: '8532 SAMPLEUM LOOP', situsCity: 'SARASOTA', situsZip: '34240',
    }];
    const out = await resolveAddressViaCountyGis({
      street: '8532 Sampleium Loop',
      city: 'Sarasota',
      zip: '34240',
      lookupParcels: async (county, { houseNumber, streetWord }) => roll.filter((r) => (
        r.county === county
        && r.situsAddress.startsWith(`${houseNumber} `)
        && r.situsAddress.includes(streetWord)
      )),
    });
    expect(out.status).toBe('suggestion_only');
    expect(out.resolved).toBeNull();
    expect(out.suggestion.street_line_1).toBe('8532 SAMPLEUM LOOP');
  });
});

describe('Brake 1a & 1b guards in call-triage-flags (strictly gated on GATE_SHARED_ADDRESS_RESOLVER=live)', () => {
  const prev = process.env.GATE_SHARED_ADDRESS_RESOLVER;
  afterEach(() => {
    if (prev === undefined) delete process.env.GATE_SHARED_ADDRESS_RESOLVER;
    else process.env.GATE_SHARED_ADDRESS_RESOLVER = prev;
  });

  test('off and shadow keep legacy behavior byte-identical', () => {
    const cityOnly = { scheduling: { status: 'none' }, property: { service_address: { city: 'Parrish' } } };
    const singleHome = { addressLine1: '100 Sample Oak Dr', addressCity: 'Bradenton', addressZip: '34211', propertyCount: 1 };
    for (const mode of ['off', 'shadow']) {
      process.env.GATE_SHARED_ADDRESS_RESOLVER = mode;
      expect(dropUnneededCallCards(['address_unverified', 'quote_promised'], cityOnly).flags).toEqual(['address_unverified', 'quote_promised']);
      expect(statesNewAddress({ property: { service_address: { city: 'Lakewood Ranch', raw_text: 'Lakewood Ranch' } } }, singleHome)).toBe(true);
    }
  });

  test('live Brake 1a drops address_unverified only on served in-area streetless non-confirmed calls (never Tampa 33602, never Punta Gorda shared ZIPs, never confirmed)', () => {
    process.env.GATE_SHARED_ADDRESS_RESOLVER = 'live';
    const parrish = { scheduling: { status: 'none' }, property: { service_address: { city: 'Parrish' } } };
    expect(dropUnneededCallCards(['address_unverified', 'quote_promised'], parrish).flags).toEqual(['quote_promised']);
    expect(dropUnneededCallCards(['address_unverified'], { ...parrish, scheduling: { status: 'confirmed' } }).flags).toEqual(['address_unverified']);
    // Out-of-area Tampa 33602, Lithia 33547, Ruskin typo 'Rusken', and conflicting Sarasota+33602 MUST keep address_unverified
    expect(dropUnneededCallCards(['address_unverified'], { scheduling: { status: 'none' }, property: { service_address: { postal_code: '33602' } } }).flags).toEqual(['address_unverified']);
    expect(dropUnneededCallCards(['address_unverified'], { scheduling: { status: 'none' }, property: { service_address: { city: 'Lithia', postal_code: '33547' } } }).flags).toEqual(['address_unverified']);
    expect(dropUnneededCallCards(['address_unverified'], { scheduling: { status: 'none' }, property: { service_address: { city: 'Rusken' } } }).flags).toEqual(['address_unverified']);
    expect(dropUnneededCallCards(['address_unverified'], { scheduling: { status: 'none' }, property: { service_address: { city: 'Sarasota', postal_code: '33602' } } }).flags).toEqual(['address_unverified']);
    // Conflicting served city + served ZIP (Venice + 34211 Bradenton) MUST keep address_unverified
    expect(dropUnneededCallCards(['address_unverified'], { scheduling: { status: 'none' }, property: { service_address: { city: 'Venice', postal_code: '34211' } } }).flags).toEqual(['address_unverified']);
    // Shared Punta Gorda ZIP 33980 without city MUST keep address_unverified
    expect(dropUnneededCallCards(['address_unverified'], { scheduling: { status: 'none' }, property: { service_address: { postal_code: '33980' } } }).flags).toEqual(['address_unverified']);
  });

  test('live Brake 1b trusts SWFL postal-city alias only for verified single-property customer (propertyCount === 1); blocks unknown/multi-property, multi-house, and relocation cues', () => {
    process.env.GATE_SHARED_ADDRESS_RESOLVER = 'live';
    const singleHome = { addressLine1: '100 Sample Oak Dr', addressCity: 'Bradenton', addressZip: '34211', propertyCount: 1 };
    expect(statesNewAddress({ property: { service_address: { city: 'Lakewood Ranch', raw_text: 'Lakewood Ranch' } } }, singleHome)).toBe(false);
    // Unknown propertyCount or multi-property -> fails closed on BOTH structured city and raw_text-only alias
    expect(statesNewAddress({ property: { service_address: { city: 'Lakewood Ranch', raw_text: 'Lakewood Ranch' } } }, { ...singleHome, propertyCount: null })).toBe(true);
    expect(statesNewAddress({ property: { service_address: { raw_text: 'Lakewood Ranch' } } }, { ...singleHome, propertyCount: null })).toBe(true);
    expect(statesNewAddress({ property: { service_address: { city: 'Bradenton' } } }, { ...singleHome, propertyCount: 3 })).toBe(true);
    expect(statesNewAddress({ property: { service_address: { street_line_1: '5723 and 5725 Sample Ave', city: 'Bradenton' } } }, singleHome)).toBe(true);
    expect(statesNewAddress({ property: { service_address: { city: 'Bradenton', raw_text: 'my new house in Bradenton' } } }, singleHome)).toBe(true);
  });
});

describe('Cross-channel wiring (calls recovery, estimate address-status, SMS intake)', () => {
  test('recovery.js keeps shadow strictly observational (no adopt, no fuzzy candidates) and adopts exact parcel in live mode', async () => {
    const base = {
      extracted: { address_line1: '11743 Sample Rina Cv', city: 'Lakewood Ranch', state: 'FL', zip: '34211' },
      avStatus: 'confirm_needed',
      deps: {
        autocomplete: async () => [],
        phonetic: async () => [],
        validate: async () => ({ status: 'confirm_needed' }),
        resolveCountyGis: async () => ({
          status: 'resolved',
          resolved: { street_line_1: '11743 SAMPLE RINA CV', city: 'BRADENTON', state: 'FL', postal_code: '34211', county: 'Manatee' },
        }),
      },
    };
    const shadow = await recoverStreetAddress({ ...base, deps: { ...base.deps, resolverMode: 'shadow' } });
    expect(shadow.recovered).toBeNull();
    expect(shadow.candidates).toEqual([]);
    expect(shadow.shadowCountyMatch).toBe(true);

    const live = await recoverStreetAddress({ ...base, deps: { ...base.deps, resolverMode: 'live' } });
    expect(live.method).toBe('county_parcel_gis');
    expect(live.recovered.address_line1).toBe('11743 SAMPLE RINA CV');

    // Call recovery passes extracted.address_line2 so a separate unit is never dropped onto a unitless parcel
    let seenUnit = null;
    await recoverStreetAddress({
      ...base,
      extracted: { ...base.extracted, address_line2: 'Apt 9' },
      deps: {
        ...base.deps,
        resolverMode: 'live',
        resolveCountyGis: async (arg) => { seenUnit = arg.unit; return { status: 'not_found', resolved: null }; },
      },
    });
    expect(seenUnit).toBe('Apt 9');

    const fuzzyShadow = await recoverStreetAddress({
      ...base,
      deps: {
        ...base.deps,
        resolverMode: 'shadow',
        resolveCountyGis: async () => ({
          status: 'suggestion_only',
          resolved: null,
          suggestion: { street_line_1: '8532 SAMPLEUM LOOP', city: 'SARASOTA', state: 'FL', postal_code: '34240', county: 'Sarasota' },
        }),
      },
    });
    expect(fuzzyShadow.recovered).toBeNull();
    expect(fuzzyShadow.candidates).toEqual([]);

    const fuzzyLive = await recoverStreetAddress({
      ...base,
      deps: { ...fuzzyShadow.deps || base.deps, resolverMode: 'live', resolveCountyGis: async () => ({ status: 'suggestion_only', resolved: null, suggestion: { street_line_1: '8532 SAMPLEUM LOOP', city: 'SARASOTA', state: 'FL', postal_code: '34240', county: 'Sarasota' } }) },
    });
    expect(fuzzyLive.recovered).toBeNull();
    expect(fuzzyLive.candidates).toEqual(['8532 SAMPLEUM LOOP, SARASOTA, FL, 34240']);
  });

  test('address-status.js scopes cache by resolverMode so rollback/flip takes effect immediately', async () => {
    const prevLookup = process.env.GATE_LOOKUP_ADDRESS_STATUS;
    process.env.GATE_LOOKUP_ADDRESS_STATUS = 'true';
    try {
      const gisMock = async () => ({
        status: 'resolved',
        resolved: { street_line_1: '11743 SAMPLE RINA CV', city: 'BRADENTON', state: 'FL', postal_code: '34211', county: 'Manatee' },
      });
      const validateMock = async () => ({ status: 'confirm_needed', inServiceArea: true, granularity: 'ROUTE', missingComponents: [], addressUse: {} });
      const live = await resolveAddressStatus('11743 Sample Rina Cv, Lakewood Ranch, FL 34211', { validate: validateMock, resolveCountyGis: gisMock, resolverMode: 'live' });
      expect(live.state).toBe(STATES.CONFIRMED);
      // Google-formatted trailing ', USA' country tail is accepted by county GIS fallback
      const withUsa = await resolveAddressStatus('11743 Sample Rina Cv, Lakewood Ranch, FL 34211, USA', { validate: validateMock, resolveCountyGis: gisMock, resolverMode: 'live' });
      expect(withUsa.state).toBe(STATES.CONFIRMED);
    // Trailing compound unit ('Bldg 2 Apt 4') is preserved in full; multi-address raw input is rejected before parsing
    let seenStatusUnit = null;
    await resolveAddressStatus('11743 Sample Rina Cv, Lakewood Ranch, FL 34211, Bldg 2 Apt 4', {
      validate: async () => ({ status: 'confirm_needed', inServiceArea: true, granularity: 'ROUTE', missingComponents: [], addressUse: {} }),
      resolveCountyGis: async (q) => { seenStatusUnit = q.unit; return { status: 'not_found', resolved: null }; },
      resolverMode: 'live',
    });
    expect(seenStatusUnit).toBe('Bldg 2 Apt 4');
    // Ordinary street names starting with 'Lot' or 'Ste' ('Lotus', 'Sterling') MUST NOT trigger unit extraction
    expect(_private.extractUnitFromRawAddress('100 Lotus Dr, Bradenton, FL 34211')).toBe('');
    expect(_private.extractUnitFromRawAddress('100 Sterling Ave, Sarasota, FL 34240')).toBe('');
    // Trailing bare unit (', 4B') and numbered second street ('and 200 4th Ave') reject before adoption
    expect(isMultiHouseAddress('100 Sample St, Bradenton and 200 4th Ave')).toBe(true);
    let sawBareUnitLookup = false;
    await resolveAddressStatus('11743 Sample Rina Cv, Lakewood Ranch, FL 34211, 4B', {
      validate: async () => ({ status: 'confirm_needed', inServiceArea: true, granularity: 'ROUTE', missingComponents: [], addressUse: {} }),
      resolveCountyGis: async (q) => { if (q.street) sawBareUnitLookup = true; return { status: 'not_eligible', resolved: null }; },
      resolverMode: 'live',
    });
    expect(sawBareUnitLookup).toBe(false);
    // Comma-free bare unit ('100 Sample St 204 Bradenton FL 34211') rejects rather than dropping '204'
    let sawCommaFreeLookup = false;
    await resolveAddressStatus('100 Sample St 204 Bradenton FL 34211', {
      validate: async () => ({ status: 'confirm_needed', inServiceArea: true, granularity: 'ROUTE', missingComponents: [], addressUse: {} }),
      resolveCountyGis: async (q) => { if (q.street) sawCommaFreeLookup = true; return { status: 'not_eligible', resolved: null }; },
      resolverMode: 'live',
    });
    expect(sawCommaFreeLookup).toBe(false);
    // Transient county_error MUST NOT be cached for 24 hours in address-status
    let countyAttempts = 0;
    const transientValidate = async () => ({ status: 'confirm_needed', inServiceArea: true, granularity: 'ROUTE', missingComponents: [], addressUse: {} });
    const transientGis = async () => { countyAttempts += 1; return { status: 'county_error', resolved: null }; };
    await resolveAddressStatus('888 Sample Transient Rd, Bradenton, FL 34211', { validate: transientValidate, resolveCountyGis: transientGis, resolverMode: 'live' });
    await resolveAddressStatus('888 Sample Transient Rd, Bradenton, FL 34211', { validate: transientValidate, resolveCountyGis: transientGis, resolverMode: 'live' });
    expect(countyAttempts).toBe(2);

    // Prefix fallback county failure propagates county_error and is NOT cached as not_found
    let prefixCalls = 0;
    const prefixErr = await resolveAddressViaCountyGis({
      street: '9999 Sampleium Loop',
      city: 'Sarasota',
      zip: '34240',
      lookupParcels: async (_c, { streetWord }) => {
        prefixCalls += 1;
        if (streetWord.length === 4) throw new Error('GIS 500');
        return [];
      },
    });
    expect(prefixErr.status).toBe('county_error');
    expect(prefixCalls).toBeGreaterThan(2);

    // Switching to off MUST NOT read the cached live confirmation!
      const offAfterLive = await resolveAddressStatus('11743 Sample Rina Cv, Lakewood Ranch, FL 34211', { validate: validateMock, resolveCountyGis: gisMock, resolverMode: 'off' });
      expect(offAfterLive.state).toBe(STATES.NEEDS_CONFIRMATION);
    } finally {
      if (prevLookup === undefined) delete process.env.GATE_LOOKUP_ADDRESS_STATUS;
      else process.env.GATE_LOOKUP_ADDRESS_STATUS = prevLookup;
    }
  });

  test('lead-intake.js resolves brand-new SMS addresses only in live mode and never overwrites an existing customer address', async () => {
    const { resolveSmsIntakeAddress } = require('../services/lead-intake');
    const gisMock = async () => ({
      status: 'resolved',
      resolved: { street_line_1: '11743 SAMPLE RINA CV', city: 'BRADENTON', state: 'FL', postal_code: '34211', county: 'Manatee' },
    });
    expect(await resolveSmsIntakeAddress('11743 Sample Rina Cv, Lakewood Ranch 34211', { hadExistingAddress: true, resolveCountyGis: gisMock, resolverMode: 'live' })).toBeNull();
    expect(await resolveSmsIntakeAddress('11743 Sample Rina Cv, Lakewood Ranch 34211', { hadExistingAddress: false, resolveCountyGis: gisMock, resolverMode: 'shadow' })).toBeNull();
    expect(await resolveSmsIntakeAddress('11743 Sample Rina Cv, Lakewood Ranch 34211', { hadExistingAddress: false, resolveCountyGis: gisMock, resolverMode: 'live' })).toEqual({
      address_line1: '11743 SAMPLE RINA CV',
      city: 'BRADENTON',
      state: 'FL',
      zip: '34211',
    });
    const { _test: intakeTest } = require('../services/lead-intake');
    expect(intakeTest.savedCustomerAddressMatches({ address_line1: '11743 SAMPLE RINA CV', zip: '34211' }, '11743 Sample Rina Cv, Lakewood Ranch 34211', { address_line1: '11743 SAMPLE RINA CV', zip: '34211' })).toBe(true);
    expect(intakeTest.savedCustomerAddressMatches({ address_line1: '11743 SAMPLE RINA CV', zip: '34211' }, '11743 Sample Rina Cv', null)).toBe(true);
    expect(intakeTest.savedCustomerAddressMatches({ address_line1: '999 Other Rd', zip: '34211' }, '11743 Sample Rina Cv', { address_line1: '11743 SAMPLE RINA CV', zip: '34211' })).toBe(false);
    // Contradictory saved city with blank ZIP MUST NOT match (Venice vs Bradenton 34211)
    expect(intakeTest.savedCustomerAddressMatches({ address_line1: '100 SAMPLE AVE', city: 'Venice', zip: null }, '100 Sample Ave, Bradenton, FL 34211', { address_line1: '100 SAMPLE AVE', city: 'BRADENTON', state: 'FL', zip: '34211' })).toBe(false);
    expect(intakeTest.savedCustomerAddressMatches({ address_line1: '100 SAMPLE AVE', city: 'Lakewood Ranch', zip: null }, '100 Sample Ave, Bradenton, FL 34211', { address_line1: '100 SAMPLE AVE', city: 'BRADENTON', state: 'FL', zip: '34211' })).toBe(true);
  });
});
